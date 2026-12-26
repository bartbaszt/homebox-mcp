// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { ResultMode, ToolProfile } from "./config.js";
import type { HomeboxClient, JsonObject, QueryValue } from "./homebox-client.js";
import type { ConnectionSessionRef, SessionStore } from "./session-store.js";
import { HomeboxMcpError, toSafeError } from "./errors.js";
import { logEvent, sessionLabel } from "./log.js";
import { currentResultMode, requestSignal, runWithCollection, runWithRequestSignal, runWithResultMode } from "./request-context.js";
import { cleanupDuplicatePhotos, createItem, createItemFull, ensurePrimaryPhoto, findOrCreateLocation, replacePrimaryPhoto, resolveTags, uploadPrimaryPhoto, upsertItemsBulk, type BulkUpsertInput, type BulkUpsertResult, type CreateItemFullResult, type ItemWorkflowInput } from "./workflows.js";

export interface ToolState {
  homebox: HomeboxClient;
  sessions: SessionStore;
  connectionSession?: ConnectionSessionRef;
  /** Default stdio session registered from HOMEBOX_TOKEN. */
  defaultSessionKey?: string;
  /** Tool surface to expose. Defaults to full. */
  toolProfile?: ToolProfile;
  /** Result rendering mode. Defaults to structured. */
  resultMode?: ResultMode;
}

type ToolRegistrar = Pick<McpServer, "registerTool">;

const authInput = {
  sessionKey: z.string().min(1).optional().describe("Optional session key returned by homebox_login or homebox_register_token. Rejected when MCP OAuth is connected."),
  token: z.string().min(1).optional().describe("Optional raw Homebox token. Rejected when MCP OAuth is connected. Prefer MCP OAuth or sessionKey so tokens stay out of prompts."),
};

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Input of every tool whose data belongs to one collection. The registrar turns collectionId into the X-Tenant header. */
const collectionInput = {
  ...authInput,
  collectionId: z.string().refine((value) => UUID_PATTERN.test(value), "collectionId must be a collection UUID from homebox_list_collections.").optional()
    .describe("Collection ID from homebox_list_collections. Omit for the user's default collection."),
};

const itemId = z.string().min(1).describe("Homebox item ID.");
const entityId = z.string().min(1).describe("Homebox entity ID.");
const entityTypeId = z.string().min(1).describe("Homebox entity type ID.");
const templateId = z.string().min(1).describe("Homebox entity template ID.");
const attachmentId = z.string().min(1).describe("Homebox attachment ID.");
const locationId = z.string().min(1).describe("Homebox location ID.");
const jsonObject = z.record(z.string(), z.unknown());
const queryValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.union([z.string(), z.number(), z.boolean()]))]);
const base64FileInput = {
  fileName: z.string().min(1),
  base64: z.string().min(1).describe("Base64 file content."),
  contentType: z.string().min(1).optional(),
};

const attachmentUploadInput = {
  fileName: z.string().min(1).optional().describe("File name. Required with base64; defaults to the filePath basename."),
  base64: z.string().min(1).optional().describe("Base64 file content. Provide exactly one of base64 or filePath."),
  filePath: z.string().min(1).optional().describe("Local file path beneath HOMEBOX_MCP_LOCAL_FILE_ROOT. Streamed to Homebox without loading the whole file into memory. Provide exactly one of base64 or filePath."),
  contentType: z.string().min(1).optional(),
};

const itemUiApiMapping = [
  "Homebox UI to API field mapping (v0.27 Entity API):",
  "- Purchase date / Data zakupu -> purchaseTime",
  "- Purchased from / Zakupiono od -> purchaseFrom",
  "- Purchase price / Cena zakupu -> purchasePrice",
  "- Manufacturer / Producent -> manufacturer",
  "- Model -> modelNumber",
  "- Serial number / Numer seryjny -> serialNumber",
  "- Notes / Notatki -> notes",
  "- Location / Lokalizacja -> parentId (container entity, location or item)",
  "- Location override -> locationId (v0.27 separate location when the parent is an item)",
  "- Tags / Tagi -> tagIds",
  "- Primary photo / thumbnail -> primary attachment or imageId",
  "Use purchaseTime for purchase date. Homebox stores it as purchaseDate.",
].join("\n");

const entityPatchFields = [
  "Supported fields for Homebox v0.27 entities:",
  "name, description, quantity, insured, archived, assetId, serialNumber,",
  "modelNumber, manufacturer, lifetimeWarranty, warrantyExpires,",
  "warrantyDetails, purchaseTime, purchaseFrom, purchasePrice,",
  "soldTime (stored as soldDate), soldTo, soldPrice, soldNotes, notes, parentId, locationId,",
  "entityTypeId, tagIds, fields, syncChildEntityLocations.",
].join("\n");

const v027Notes = [
  "Homebox v0.27 notes:",
  "- Items and locations are unified as entities via /api/v1/entities.",
  "- parentId is containment: the entity may be a location or another item.",
  "- locationId is a separate location override (issue #1688). With no parentId, Homebox makes it the parent location. With an item parent, it stores where the item lives. A different location parent is rejected.",
  "- GET /entities returns read-only location (resolved own override or nearest location ancestor) and locationId only when the entity has its own override. Do not send inherited locationId back.",
  "- Use entityTypeId to control whether an entity is an item or location; query /api/v1/entity-types.",
  "- PATCH /entities/{id} supports entityTypeId, parentId, locationId, quantity and tagIds.",
  "- PUT /entities/{id} replaces the full entity; GET before PUT and merge to avoid field loss.",
  "- assetId may be auto-generated; external order IDs usually belong in notes or custom fields unless overwriting assetId is intended.",
].join("\n");

const purchaseImportWorkflow = [
  "Recommended purchase/import workflow:",
  "1. Resolve location by name (locations are entities with isLocation=true).",
  "2. Resolve or create tags.",
  "3. Create entity with stable fields: name, description, quantity, parentId, tagIds.",
  "4. Update purchasePrice, purchaseTime, purchaseFrom, manufacturer, modelNumber and notes with homebox_update_item (GET-merge-PUT), never PATCH.",
  "5. Upload primary photo.",
  "6. Verify with homebox_get_entity.",
].join("\n");

const itemPayloadFields = {
  name: z.string().min(1).optional().describe("Item name."),
  description: z.string().min(1).optional(),
  quantity: z.number().nonnegative().optional(),
  insured: z.boolean().optional(),
  archived: z.boolean().optional(),
  assetId: z.string().min(1).optional().describe("Homebox asset ID. May be auto-generated; do not store external order IDs here unless intended."),
  serialNumber: z.string().min(1).optional(),
  modelNumber: z.string().min(1).optional().describe("Homebox UI: Model."),
  manufacturer: z.string().min(1).optional().describe("Homebox UI: Manufacturer / Producent."),
  lifetimeWarranty: z.boolean().optional(),
  warrantyExpires: z.string().min(1).optional(),
  warrantyDetails: z.string().min(1).optional(),
  purchaseTime: z.string().min(1).optional().describe("Homebox UI: Purchase date / Data zakupu. Sent to Homebox as purchaseDate (Homebox expects purchaseDate, not purchaseTime). Format YYYY-MM-DD or ISO 8601."),
  purchaseDate: z.string().min(1).optional().describe("Direct Homebox purchase date. Prefer purchaseTime which is translated to purchaseDate automatically."),
  purchaseFrom: z.string().min(1).optional().describe("Homebox UI: Purchased from / Zakupiono od."),
  purchasePrice: z.number().nonnegative().optional().describe("Homebox UI: Purchase price / Cena zakupu."),
  soldTime: z.string().min(1).optional().describe("Homebox UI: Sold date / Data sprzedaży. Sent to Homebox as soldDate. Format YYYY-MM-DD or ISO 8601."),
  soldDate: z.string().min(1).optional().describe("Direct Homebox sold date. Same as soldTime."),
  soldTo: z.string().min(1).optional(),
  soldPrice: z.number().nonnegative().optional(),
  soldNotes: z.string().min(1).optional(),
  notes: z.string().min(1).optional().describe("Homebox UI: Notes / Notatki."),
  locationId: z.string().min(1).optional().describe("Homebox v0.27 location override. With no parentId, Homebox uses it as the parent location. With an item parent, it records where the item lives without changing containment. Rejected when parentId is a different location."),
  parentId: z.string().min(1).optional().describe("Parent entity ID (container). May be a location or another item."),
  tagIds: z.array(z.string().min(1)).optional().describe("Homebox tag IDs. Resolve names with homebox_resolve_tags first. An update replaces all tags of the item, so include the ones to keep."),
  fields: z.array(jsonObject).optional().describe("Custom fields. homebox_update_item preserves existing fields and merges by id/name."),
  syncChildItemsLocations: z.boolean().optional(),
  syncChildEntityLocations: z.boolean().optional(),
};
const itemCreateBody = z.object({
  name: z.string().min(1).describe("Item name."),
  description: z.string().min(1).optional(),
  quantity: z.number().nonnegative().optional(),
  parentId: z.string().min(1).optional().describe("Parent entity ID (container). May be a location or another item."),
  locationId: z.string().min(1).optional().describe("Homebox v0.27 location override; distinct from parentId."),
  manufacturer: z.string().min(1).optional().describe("Homebox UI: Manufacturer / Producent."),
  modelNumber: z.string().min(1).optional().describe("Homebox UI: Model."),
  entityTypeId: entityTypeId.optional(),
  tagIds: z.array(z.string().min(1)).optional(),
  insured: z.boolean().optional(),
  archived: z.boolean().optional(),
  assetId: z.string().min(1).optional().describe("Homebox asset ID. May be auto-generated; do not store external order IDs here unless intended."),
  syncChildEntityLocations: z.boolean().optional(),
  syncChildItemsLocations: z.boolean().optional().describe("Alias for syncChildEntityLocations; normalized before the Homebox request."),
}).strict();
const itemUpdateBody = z.object(itemPayloadFields).passthrough();
const directEntityPatchBody = z.object({
  entityTypeId: entityTypeId.optional(),
  parentId: z.string().min(1).optional().describe("Parent entity ID (container). May be a location or another item."),
  locationId: z.string().min(1).optional().describe("Homebox v0.27 location override; distinct from parentId."),
  quantity: z.number().nonnegative().optional(),
  tagIds: z.array(z.string().min(1)).optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, {
  message: "Provide at least one mutation: entityTypeId, parentId, locationId, quantity or tagIds.",
});

const arrayDataOutput = { data: z.array(z.unknown()) };
const publicSessionOutput = {
  sessionKey: z.string(),
  username: z.string().optional(),
  expiresAt: z.string().optional(),
  hasAttachmentToken: z.boolean(),
  createdAt: z.string(),
  refreshedAt: z.string().optional(),
};
const logoutOutput = { removed: z.boolean() };
const downloadedFileOutput = {
  contentType: z.string().optional(),
  contentLength: z.number().int().nonnegative(),
  base64: z.string().optional().describe("Base64 content when the file was not saved to disk."),
  text: z.string().optional(),
  savedPath: z.string().optional().describe("Absolute path when the file was saved to disk."),
  relativePath: z.string().optional().describe("Path relative to HOMEBOX_MCP_LOCAL_FILE_ROOT when saved."),
  fileName: z.string().optional(),
};
const downloadedAttachmentOutput = { ...downloadedFileOutput, itemId: z.string(), attachmentId: z.string() };
const downloadedEntityAttachmentOutput = { ...downloadedFileOutput, entityId: z.string(), attachmentId: z.string() };
const downloadedGroupExportOutput = { ...downloadedFileOutput, exportId: z.string() };
const saveDownloadInput = {
  saveTo: z.string().min(1).optional().describe("Save inside HOMEBOX_MCP_LOCAL_FILE_ROOT at this relative or absolute file path. Fails if the file exists."),
  saveDirectory: z.string().min(1).optional().describe("Save into this directory inside HOMEBOX_MCP_LOCAL_FILE_ROOT with a unique file name."),
  fileName: z.string().min(1).optional().describe("Preferred file name for saveDirectory; extension is inferred from contentType when missing."),
};
const workflowFieldValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.union([z.string(), z.number(), z.boolean()]))]);
const itemWorkflowFields = {
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  quantity: z.number().nonnegative().optional(),
  insured: z.boolean().optional(),
  archived: z.boolean().optional(),
  assetId: z.string().min(1).optional().describe("Homebox asset ID. Prefer custom fields for external order IDs unless overwriting assetId is intended."),
  serialNumber: z.string().min(1).optional(),
  modelNumber: z.string().min(1).optional().describe("Homebox UI: Model."),
  manufacturer: z.string().min(1).optional().describe("Homebox UI: Manufacturer / Producent."),
  lifetimeWarranty: z.boolean().optional(),
  warrantyExpires: z.string().min(1).optional(),
  warrantyDetails: z.string().min(1).optional(),
  purchaseTime: z.string().min(1).optional().describe("Homebox UI: Purchase date / Data zakupu. Sent to Homebox as purchaseDate (Homebox expects purchaseDate, not purchaseTime). Format YYYY-MM-DD or ISO 8601."),
  purchaseDate: z.string().min(1).optional().describe("Direct Homebox purchase date. Prefer purchaseTime which is translated to purchaseDate automatically."),
  purchasePrice: z.number().nonnegative().optional(),
  purchaseFrom: z.string().min(1).optional(),
  soldTime: z.string().min(1).optional().describe("Homebox UI: Sold date / Data sprzedaży. Sent to Homebox as soldDate. Format YYYY-MM-DD or ISO 8601."),
  soldDate: z.string().min(1).optional().describe("Direct Homebox sold date. Same as soldTime."),
  soldTo: z.string().min(1).optional(),
  soldPrice: z.number().nonnegative().optional(),
  soldNotes: z.string().min(1).optional(),
  notes: z.string().min(1).optional().describe("Homebox UI: Notes / Notatki."),
  externalSource: z.string().min(1).optional(),
  externalAssetId: z.string().min(1).optional(),
  orderId: z.string().min(1).optional(),
  sourceUrls: z.array(z.string().url()).optional(),
  labels: z.array(z.string().min(1)).optional().describe("Homebox tag names to resolve into tagIds."),
  locationId: locationId.optional().describe("Location used as the parent when no item parent is given."),
  locationOverrideId: z.string().min(1).optional().describe("Homebox v0.27 locationId override. With an item parent, records where the item lives without changing containment."),
  locationName: z.string().min(1).optional().describe("Location name or path like Garage/Shelf. Created when createMissingLocation is true."),
  customFields: z.record(z.string(), workflowFieldValue).optional(),
  body: jsonObject.optional().describe("Additional Homebox payload merged before workflow fields."),
  photoUrl: z.string().url().optional().describe("Direct image file URL only. Must return image/jpeg, image/png or image/webp. Do NOT pass product page URLs (Amazon /dp/..., AliExpress /item/...) — store those in sourceUrls instead. Local file paths are not supported."),
  photoFileName: z.string().min(1).optional(),
  photoContentType: z.string().min(1).optional(),
  photoIsPrimary: z.boolean().optional().default(true).describe("false adds the photo without making it the primary one. Homebox always makes the first photo of an item primary."),
};
const itemWorkflowInput = {
  ...itemWorkflowFields,
  createMissingTags: z.boolean().optional().default(false),
  createMissingLocation: z.boolean().optional().default(true),
  dryRun: z.boolean().optional().default(false),
};
const bulkUpsertInput = {
  ...collectionInput,
  locationId: locationId.optional().describe("Default location for entries without their own locationId or locationName."),
  locationOverrideId: z.string().min(1).optional().describe("Homebox v0.27 locationId override for items whose parent is another item."),
  locationName: z.string().min(1).optional(),
  createMissingTags: z.boolean().optional().default(false),
  createMissingLocation: z.boolean().optional().default(true),
  dedupeBy: z.array(z.enum(["externalAssetId", "orderId", "name"])).min(1).optional(),
  tagMode: z.enum(["merge", "replace"]).optional().default("merge").describe("merge keeps the tags that a matched item already has and adds the labels. replace sets exactly the labels of the entry; entries without labels keep their tags."),
  dryRun: z.boolean().optional().default(false),
  items: z.array(z.object({
    ...itemWorkflowFields,
    // No defaults here: a default would override the value given for the whole call.
    createMissingTags: z.boolean().optional().describe("Overrides createMissingTags of the call."),
    createMissingLocation: z.boolean().optional().describe("Overrides createMissingLocation of the call."),
  })).min(1),
};
const tagResolutionOutput = {
  requested: z.array(z.string()),
  resolved: z.array(z.object({ name: z.string(), id: z.string().optional(), created: z.boolean(), tag: z.unknown().optional() })),
  unresolved: z.array(z.string()),
  toCreate: z.array(z.string()),
  dryRun: z.boolean(),
};
const locationResolutionOutput = {
  locationId: z.string().optional(),
  location: z.unknown().optional(),
  path: z.array(z.string()),
  created: z.boolean(),
  matched: z.boolean(),
  dryRun: z.boolean(),
  toCreate: z.array(z.string()),
  unresolved: z.string().optional(),
};
const photoUploadOutput = {
  itemId: z.string(),
  primary: z.literal(true),
  source: z.enum(["url", "base64", "file", "existing"]),
  url: z.string().optional(),
  fileName: z.string().optional(),
  contentType: z.string().optional(),
  contentLength: z.number().int().nonnegative().optional(),
  attachment: z.unknown().optional(),
  warnings: z.array(z.string()).optional(),
};
const replacePhotoOutput = {
  ...photoUploadOutput,
  previousPrimaryAttachmentIds: z.array(z.string()),
  deletedPreviousPrimaryIds: z.array(z.string()),
};
const ensurePrimaryPhotoOutput = {
  ...photoUploadOutput,
  reused: z.boolean(),
  primaryAttachmentId: z.string().optional(),
};
const cleanupDuplicatePhotosOutput = {
  itemId: z.string(),
  keptPrimaryAttachmentId: z.string().optional(),
  deletedAttachmentIds: z.array(z.string()),
  duplicateGroups: z.number(),
  warnings: z.array(z.string()),
};
const createItemFullOutput = {
  dryRun: z.boolean(),
  payload: z.unknown(),
  tags: z.unknown(),
  location: z.unknown().optional(),
  itemId: z.string().optional(),
  item: z.unknown().optional(),
  photo: z.unknown().optional(),
  warnings: z.array(z.string()).optional().describe("Requested tags or locations that were not found and therefore not set."),
  errors: z.array(z.unknown()).optional(),
};
const bulkUpsertOutput = {
  dryRun: z.boolean(),
  created: z.array(z.unknown()),
  updated: z.array(z.unknown()),
  skipped: z.array(z.unknown()),
  errors: z.array(z.unknown()),
};

const AUTH_TOOL_PATTERN = /^homebox_(login|logout|refresh_session|register_token)$/;
const CORE_WRITE_TOOLS = new Set([
  "homebox_create_item",
  "homebox_update_item",
  "homebox_create_item_full",
  "homebox_upsert_items_bulk",
  "homebox_import_items_bulk",
  "homebox_resolve_tags",
  "homebox_resolve_location",
  "homebox_find_or_create_location",
  "homebox_create_tag",
  "homebox_create_location",
  "homebox_upload_attachment",
  "homebox_upload_entity_attachment",
]);
const CONFIRM_REQUIRED_TOOLS = new Set([
  "homebox_delete_item",
  "homebox_delete_maintenance_entry",
  "homebox_delete_notifier",
  "homebox_delete_entity",
  "homebox_delete_entity_attachment",
  "homebox_delete_entity_type",
  "homebox_delete_entity_template",
  "homebox_delete_attachment",
  "homebox_cleanup_duplicate_photos",
  "homebox_delete_location",
  "homebox_delete_tag",
  "homebox_delete_group",
  "homebox_delete_group_invitation",
  "homebox_delete_group_export",
  "homebox_delete_user_self",
  "homebox_delete_api_key",
  "homebox_action_wipe_inventory",
  "homebox_action_zero_item_time_fields",
  "homebox_remove_group_member",
]);
const MUTATING_API_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function needsConfirmationSchema(name: string): boolean {
  return CONFIRM_REQUIRED_TOOLS.has(name) || name === "homebox_api_request" || name === "homebox_ensure_primary_photo" || name === "homebox_replace_primary_photo";
}

function requiresConfirmation(name: string, args: Record<string, unknown>): boolean {
  if (CONFIRM_REQUIRED_TOOLS.has(name)) return true;
  if (name === "homebox_ensure_primary_photo") return args.cleanupDuplicates === true;
  if (name === "homebox_replace_primary_photo") return args.deletePreviousPrimary !== false;
  if (name !== "homebox_api_request") return false;
  const method = typeof args.method === "string" ? args.method.toUpperCase() : "GET";
  return MUTATING_API_METHODS.has(method);
}

/**
 * Harnesses differ in how many tools they can present to a model. Profiles filter
 * registration before the MCP server advertises its capabilities, so hidden tools
 * cost no schema tokens. `full` is the default. Destructive tools get a `confirm`
 * gate on top of the MCP destructive annotation.
 */
function createToolRegistrar(server: McpServer, state: ToolState): ToolRegistrar {
  const profile = state.toolProfile ?? "full";
  const resultMode = state.resultMode ?? "structured";
  interface MinimalToolConfig {
    annotations?: { readOnlyHint?: boolean };
    inputSchema?: unknown;
  }
  type MinimalToolHandler = (args: Record<string, unknown>, extra: unknown) => unknown;
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: MinimalToolConfig,
    handler: MinimalToolHandler,
  ) => unknown;
  const withRequestSignal = (handler: MinimalToolHandler): MinimalToolHandler => (args, extra) => {
    const connectionSignal = requestSignal();
    const handlerSignal = (extra as { signal?: AbortSignal } | undefined)?.signal;
    const signal = connectionSignal && handlerSignal ? AbortSignal.any([connectionSignal, handlerSignal]) : handlerSignal ?? connectionSignal;
    const { collectionId, ...rest } = args;
    return runWithResultMode(resultMode, () => runWithRequestSignal(signal, () => runWithCollection(collectionId as string | undefined, () => handler(rest, extra))));
  };
  const registerTool = (name: string, config: MinimalToolConfig, handler: MinimalToolHandler): unknown => {
    const readOnly = config.annotations?.readOnlyHint === true;
    const allowed =
      profile === "full"
        ? true
        : profile === "core"
          ? readOnly || AUTH_TOOL_PATTERN.test(name) || CORE_WRITE_TOOLS.has(name)
          : AUTH_TOOL_PATTERN.test(name) || /attachment|photo/.test(name);
    if (!allowed) return undefined;
    if (!needsConfirmationSchema(name)) return register(name, config, withRequestSignal(handler));
    const existingSchema =
      config.inputSchema && typeof config.inputSchema === "object"
        ? (config.inputSchema as Record<string, unknown>)
        : {};
    const guardedConfig: MinimalToolConfig = {
      ...config,
      inputSchema: {
        ...existingSchema,
        confirm: z.boolean().optional().describe("Must be true for deletes and mutating homebox_api_request calls."),
      },
    };
    return register(name, guardedConfig, withRequestSignal(async (args, extra) => {
      const { confirm, ...rest } = args;
      if (!requiresConfirmation(name, args)) return handler(rest, extra);
      if (confirm !== true) {
        return { isError: true, content: [{ type: "text", text: `${name} requires confirm=true for this destructive operation.` }] };
      }
      let ok = false;
      try {
        const result = await handler(rest, extra);
        ok = (result as { isError?: boolean } | undefined)?.isError !== true;
        return result;
      } finally {
        logEvent("info", "destructive_tool", {
          tool: name,
          method: name === "homebox_api_request" ? String(args.method).toUpperCase() : undefined,
          ok,
          session: sessionLabel(state.connectionSession?.current.sessionKey ?? (args.sessionKey as string | undefined) ?? state.defaultSessionKey),
        });
      }
    }));
  };
  return { registerTool: registerTool as unknown as ToolRegistrar["registerTool"] };
}

export function registerHomeboxTools(httpServer: McpServer, state: ToolState): void {
  const server = createToolRegistrar(httpServer, state);
  server.registerTool(
    "homebox_status",
    {
      title: "Get Homebox Status",
      description: "Read Homebox instance status from /api/v1/status. Does not require a Homebox user session.",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    () => toolResult(() => state.homebox.status(), "Homebox status loaded"),
  );

  server.registerTool(
    "homebox_list_currencies",
    {
      title: "List Homebox Currencies",
      description: "List available Homebox currencies via GET /api/v1/currencies.",
      inputSchema: { ...authInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listCurrencies(optionalTokenFrom(args, state)), "Currencies loaded"),
  );

  server.registerTool(
    "homebox_login",
    {
      title: "Login To Homebox",
      description: "Authenticate a Homebox user. Password is discarded; returned sessionKey is kept only in memory.",
      inputSchema: {
        username: z.string().min(1).describe("Homebox username or email."),
        password: z.string().min(1).describe("Homebox password. Never stored."),
        stayLoggedIn: z.boolean().optional().default(true),
      },
      outputSchema: publicSessionOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ username, password, stayLoggedIn }) =>
      toolResult(async () => {
        ensureSessionToolsAllowed(state);
        const login = await state.homebox.login(username, password, stayLoggedIn ?? true);
        const ownerId = await state.homebox.getUserId(login.token).catch(async (error: unknown) => {
          await state.homebox.logout(login.token).catch(() => undefined);
          throw error;
        });
        return state.sessions.set({
          token: login.token,
          username,
          ownerId,
          expiresAt: login.expiresAt,
          attachmentToken: login.attachmentToken,
        });
      }, "Login successful. Use sessionKey for later tools."),
  );

  server.registerTool(
    "homebox_register_token",
    {
      title: "Register Existing Homebox Token",
      description: "Check an existing Homebox token or API key with Homebox, store it in memory and return a sessionKey.",
      inputSchema: {
        token: z.string().min(1).describe("Homebox bearer token."),
        username: z.string().min(1).optional(),
        expiresAt: z.string().refine((value) => Number.isFinite(Date.parse(value)), "expiresAt must be a valid date").optional(),
      },
      outputSchema: publicSessionOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ token, username, expiresAt }) =>
      toolResult(async () => {
        ensureSessionToolsAllowed(state);
        const ownerId = await state.homebox.getUserId(token);
        return state.sessions.set({ token, username, expiresAt, ownerId });
      }, "Token registered. Use sessionKey for later tools."),
  );

  server.registerTool(
    "homebox_refresh_session",
    {
      title: "Refresh Homebox Session",
      description: "Refresh a Homebox session token through /api/v1/users/refresh.",
      inputSchema: { sessionKey: z.string().min(1) },
      outputSchema: publicSessionOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ sessionKey }) =>
      toolResult(async () => {
        ensureSessionToolsAllowed(state);
        const session = state.sessions.get(sessionKey);
        const refreshed = await state.homebox.refresh(session.token);
        return state.sessions.updateToken(sessionKey, refreshed.token, refreshed.expiresAt, refreshed.attachmentToken);
      }, "Session refreshed"),
  );

  server.registerTool(
    "homebox_logout",
    {
      title: "Logout Homebox Session",
      description: "Remove an in-memory Homebox session from this MCP server.",
      inputSchema: { sessionKey: z.string().min(1) },
      outputSchema: logoutOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ sessionKey }) => toolResult(() => {
      ensureSessionToolsAllowed(state);
      return { removed: state.sessions.delete(sessionKey) };
    }, "Session removed"),
  );

  server.registerTool(
    "homebox_list_collections",
    {
      title: "List Homebox Collections",
      description: "List the collections (Homebox groups) of the user via /api/v1/groups/all. Pass an id as collectionId to other tools to read or change that collection. homebox_get_user_self returns the default one as defaultGroupId.",
      inputSchema: { ...authInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listCollections(tokenFrom(args, state)), "Collections loaded"),
  );

  server.registerTool(
    "homebox_list_items",
    {
      title: "List Homebox Items",
      description: "List Homebox items (non-location entities) via /api/v1/entities with pagination. Accepts page, pageSize, collectionId and extra query parameters.",
      inputSchema: {
        ...collectionInput,
        page: z.number().int().positive().optional(),
        pageSize: z.number().int().positive().max(500).optional(),
        query: z.record(z.string(), queryValue).optional().describe("Additional Homebox query parameters."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => state.homebox.listItems(tokenFrom(args, state), args as { page?: number; pageSize?: number; query?: Record<string, QueryValue> }),
        "Items loaded",
      ),
  );

  server.registerTool(
    "homebox_get_item",
    {
      title: "Get Homebox Item",
      description: "Get full Homebox entity detail by ID. Use this after create/update to verify important fields such as purchaseTime, purchaseFrom, manufacturer, modelNumber and notes.",
      inputSchema: { ...collectionInput, itemId },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getItem(tokenFrom(args, state), args.itemId), "Entity loaded"),
  );

  server.registerTool(
    "homebox_create_item",
    {
      title: "Create Homebox Item",
      description: [
        "Low-level strict create via POST /api/v1/entities.",
        "Homebox v0.27 stores only name, description, quantity, parentId, locationId, manufacturer, modelNumber, entityTypeId and tagIds on POST. insured, archived, assetId and syncChildEntityLocations/syncChildItemsLocations are saved with a follow-up GET-merge-PUT.",
        "If that update fails, the error names the created item ID. Do not create the item again; finish it with homebox_update_item.",
        "Purchase, serial, notes and custom-field values are not accepted here. Use homebox_create_item_full, which creates core fields then applies detail fields through safe GET-merge-PUT.",
        v027Notes,
      ].join("\n\n"),
      inputSchema: z.object({ ...collectionInput, body: itemCreateBody.describe("Strict Homebox v0.27 entity create payload.") }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => createItem(state.homebox, tokenFrom(args, state), args.body as JsonObject), "Entity created"),
  );

  server.registerTool(
    "homebox_update_item",
    {
      title: "Update Homebox Item Safely",
      description: [
        "Update an entity by reading current entity, merging patch, and PUT-ing full payload. Preserves fields/tags and converts parent to parentId.",
        "Required: itemId Homebox entity UUID; patch partial entity fields to update.",
        "Homebox purchase, serial, notes and custom-field updates require this GET-merge-PUT path; never send them through PATCH.",
        entityPatchFields,
        itemUiApiMapping,
        v027Notes,
      ].join("\n\n"),
      inputSchema: { ...collectionInput, itemId, patch: itemUpdateBody.describe("Partial entity fields to merge into current entity. Use purchaseTime, not purchaseDate. Use parentId for containment and locationId for the separate location override.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateItem(tokenFrom(args, state), args.itemId, args.patch as JsonObject), "Entity updated"),
  );

  server.registerTool(
    "homebox_put_item",
    {
      title: "Replace Homebox Item",
      description: [
        "Direct PUT /api/v1/entities/{id}. Caller must provide full entity payload; use homebox_update_item for safe partial updates.",
        "Partial PUT can drop fields/tags. Prefer homebox_update_item unless replacing the full object intentionally.",
        itemUiApiMapping,
      ].join("\n\n"),
      inputSchema: { ...collectionInput, itemId, body: jsonObject.describe("Full Homebox entity payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.putItem(tokenFrom(args, state), args.itemId, args.body as JsonObject), "Entity replaced"),
  );

  server.registerTool(
    "homebox_patch_item",
    {
      title: "Patch Homebox Item",
      description: "Direct strict PATCH /api/v1/entities/{id}. Requires at least one of entityTypeId, parentId/locationId, quantity or tagIds; no other fields are accepted. Purchase, manufacturer, model, serial, notes and custom-field updates require homebox_update_item GET-merge-PUT and must never use PATCH.",
      inputSchema: z.object({ ...collectionInput, itemId, patch: directEntityPatchBody }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.patchItem(tokenFrom(args, state), args.itemId, args.patch as JsonObject), "Entity patched"),
  );

  server.registerTool(
    "homebox_delete_item",
    {
      title: "Delete Homebox Item",
      description: "Delete a Homebox entity by ID.",
      inputSchema: { ...collectionInput, itemId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteItem(tokenFrom(args, state), args.itemId), "Entity deleted"),
  );

  registerEntityTools(server, state);
  registerAttachmentTools(server, state);
  registerWorkflowTools(server, state);
  registerLocationAndFieldTools(server, state);
  registerMaintenanceTools(server, state);
  registerNotifierTools(server, state);
  registerTagTools(server, state);
  registerGroupTools(server, state);
  registerActionsTools(server, state);
  registerReportingTools(server, state);
  registerUserTools(server, state);
  registerBarcodeAssetTools(server, state);
  registerGenericRequestTool(server, state);
}

function registerMaintenanceTools(server: ToolRegistrar, state: ToolState): void {
  const maintenanceId = z.string().min(1).describe("Homebox maintenance entry ID.");

  server.registerTool(
    "homebox_list_maintenance",
    {
      title: "List Maintenance",
      description: "Query maintenance log across all entities via GET /api/v1/maintenance. Defaults to status=both when not provided.",
      inputSchema: { ...collectionInput, status: z.enum(["scheduled", "completed", "both"]).optional() },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listMaintenance(tokenFrom(args, state), args.status), "Maintenance loaded"),
  );

  server.registerTool(
    "homebox_update_maintenance_entry",
    {
      title: "Update Maintenance Entry",
      description: "Update maintenance entry via PUT /api/v1/maintenance/{id}. Payload: name, description, scheduledDate, completedDate, cost.",
      inputSchema: { ...collectionInput, maintenanceId, body: jsonObject.describe("Maintenance entry update payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateMaintenanceEntry(tokenFrom(args, state), args.maintenanceId, args.body as JsonObject), "Maintenance entry updated"),
  );

  server.registerTool(
    "homebox_delete_maintenance_entry",
    {
      title: "Delete Maintenance Entry",
      description: "Delete maintenance entry via DELETE /api/v1/maintenance/{id}.",
      inputSchema: { ...collectionInput, maintenanceId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteMaintenanceEntry(tokenFrom(args, state), args.maintenanceId), "Maintenance entry deleted"),
  );
}

function registerNotifierTools(server: ToolRegistrar, state: ToolState): void {
  const notifierId = z.string().min(1).describe("Homebox notifier ID.");

  server.registerTool(
    "homebox_list_notifiers",
    {
      title: "List Notifiers",
      description: "List notifiers via GET /api/v1/notifiers.",
      inputSchema: { ...collectionInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listNotifiers(tokenFrom(args, state)), "Notifiers loaded"),
  );

  server.registerTool(
    "homebox_create_notifier",
    {
      title: "Create Notifier",
      description: "Create notifier via POST /api/v1/notifiers. Payload: name, url, isActive.",
      inputSchema: { ...collectionInput, body: jsonObject.describe("Notifier create payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createNotifier(tokenFrom(args, state), args.body as JsonObject), "Notifier created"),
  );

  server.registerTool(
    "homebox_test_notifier",
    {
      title: "Test Notifier URL",
      description: "Test notifier URL via POST /api/v1/notifiers/test?url=<url>.",
      inputSchema: { ...collectionInput, url: z.string().url().describe("Notifier URL to test.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.testNotifier(tokenFrom(args, state), args.url), "Notifier test sent"),
  );

  server.registerTool(
    "homebox_update_notifier",
    {
      title: "Update Notifier",
      description: "Update notifier via PUT /api/v1/notifiers/{id}.",
      inputSchema: { ...collectionInput, notifierId, body: jsonObject.describe("Notifier update payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateNotifier(tokenFrom(args, state), args.notifierId, args.body as JsonObject), "Notifier updated"),
  );

  server.registerTool(
    "homebox_delete_notifier",
    {
      title: "Delete Notifier",
      description: "Delete notifier via DELETE /api/v1/notifiers/{id}.",
      inputSchema: { ...collectionInput, notifierId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteNotifier(tokenFrom(args, state), args.notifierId), "Notifier deleted"),
  );
}

function registerEntityTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_list_entities",
    {
      title: "List Entities",
      description: "Query Homebox entities via /api/v1/entities. Pass isLocation=true to list locations. Use parentIds to filter by effective location, not only direct parent. Supports q (names, descriptions, serial/model numbers, manufacturers, notes, purchase sources, tag names, custom field values; #assetId lookup; quoted exact phrases), tags, matchAllTags, negateTags, entityTypeIds, orderBy, orderDirection, includeArchived, fields filter.",
      inputSchema: {
        ...collectionInput,
        q: z.string().min(1).optional().describe("Search string."),
        page: z.number().int().positive().optional(),
        pageSize: z.number().int().positive().max(500).optional(),
        tags: z.array(z.string().min(1)).optional().describe("Tag IDs to filter by."),
        parentIds: z.array(z.string().min(1)).optional().describe("Effective location entity IDs. Matches entities whose resolved location is one of these IDs, not only direct children."),
        isLocation: z.boolean().optional().describe("true returns locations only; omit/false for items only."),
        filterChildren: z.boolean().optional().describe("When isLocation=true, return only root locations."),
        negateTags: z.boolean().optional().describe("Exclude entities matching the given tags."),
        matchAllTags: z.boolean().optional().describe("Require all tags instead of any tag."),
        entityTypeIds: z.array(z.string().min(1)).optional().describe("Entity type IDs. Takes precedence over isLocation."),
        orderBy: z.string().min(1).optional().describe("Sort field: name, createdAt, updatedAt."),
        orderDirection: z.enum(["asc", "desc"]).optional().describe("Sort direction."),
        includeArchived: z.boolean().optional().describe("Include archived entities."),
        fields: z.array(z.string().min(1)).optional().describe("Filter by custom field values in fieldName=value format."),
        query: z.record(z.string(), queryValue).optional().describe("Additional Homebox query parameters."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => state.homebox.listEntities(tokenFrom(args, state), args as Parameters<typeof state.homebox.listEntities>[1]),
        "Entities loaded",
      ),
  );

  server.registerTool(
    "homebox_create_entity",
    {
      title: "Create Entity",
      description: "Create an entity via POST /api/v1/entities. Homebox v0.27 stores only name, description, quantity, parentId, locationId, manufacturer, modelNumber, entityTypeId and tagIds here and ignores all other fields without an error; set those with homebox_update_item. For natural-language purchase/import workflows, prefer homebox_create_item_full or homebox_upsert_items_bulk.",
      inputSchema: { ...collectionInput, body: jsonObject.describe("Entity create payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createEntity(tokenFrom(args, state), args.body as JsonObject), "Entity created"),
  );

  server.registerTool(
    "homebox_export_entities",
    {
      title: "Export Entities",
      description: "Export entities CSV via GET /api/v1/entities/export. Returns base64 and text when response is textual.",
      inputSchema: { ...collectionInput },
      outputSchema: downloadedFileOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.exportEntities(tokenFrom(args, state)), "Entities exported"),
  );

  server.registerTool(
    "homebox_import_entities",
    {
      title: "Import Entities",
      description: "Import entities CSV via POST /api/v1/entities/import using multipart field csv.",
      inputSchema: { ...collectionInput, ...base64FileInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () =>
          state.homebox.importEntities({
            token: tokenFrom(args, state),
            fileName: args.fileName,
            base64: args.base64,
            contentType: args.contentType,
          }),
        "Entities imported",
      ),
  );

  server.registerTool(
    "homebox_list_entity_field_names",
    {
      title: "List Entity Field Names",
      description: "List entity custom field names via GET /api/v1/entities/fields.",
      inputSchema: { ...collectionInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listEntityFieldNames(tokenFrom(args, state)), "Entity field names loaded"),
  );

  server.registerTool(
    "homebox_list_entity_field_values",
    {
      title: "List Entity Field Values",
      description: "List distinct values for one entity custom field via GET /api/v1/entities/fields/values?field=<name>.",
      inputSchema: { ...collectionInput, field: z.string().min(1).describe("Entity custom field name.") },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listEntityFieldValues(tokenFrom(args, state), args.field), "Entity field values loaded"),
  );

  server.registerTool(
    "homebox_list_entities_tree",
    {
      title: "List Entity Tree",
      description: "Read location/entity tree via GET /api/v1/entities/tree.",
      inputSchema: { ...collectionInput, withItems: z.boolean().optional().describe("Include items in response tree.") },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listEntitiesTree(tokenFrom(args, state), args.withItems), "Entity tree loaded"),
  );

  server.registerTool(
    "homebox_get_entity",
    {
      title: "Get Entity",
      description: "Get entity detail via GET /api/v1/entities/{id}.",
      inputSchema: { ...collectionInput, entityId },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getEntity(tokenFrom(args, state), args.entityId), "Entity loaded"),
  );

  server.registerTool(
    "homebox_put_entity",
    {
      title: "Replace Entity",
      description: "Direct PUT /api/v1/entities/{id}. Caller must provide Homebox entity payload. Use homebox_update_item for safe partial updates.",
      inputSchema: { ...collectionInput, entityId, body: jsonObject.describe("Entity update payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.putEntity(tokenFrom(args, state), args.entityId, args.body as JsonObject), "Entity replaced"),
  );

  server.registerTool(
    "homebox_patch_entity",
    {
      title: "Patch Entity",
      description: "Direct strict PATCH /api/v1/entities/{id}. Requires at least one of entityTypeId, parentId/locationId, quantity or tagIds; no other fields are accepted. Purchase, manufacturer, model, serial, notes and custom-field updates require homebox_update_item GET-merge-PUT and must never use PATCH.",
      inputSchema: z.object({ ...collectionInput, entityId, patch: directEntityPatchBody.describe("Strict Homebox v0.27 entity patch payload.") }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.patchEntity(tokenFrom(args, state), args.entityId, args.patch as JsonObject), "Entity patched"),
  );

  server.registerTool(
    "homebox_delete_entity",
    {
      title: "Delete Entity",
      description: "Delete entity via DELETE /api/v1/entities/{id}.",
      inputSchema: { ...collectionInput, entityId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteEntity(tokenFrom(args, state), args.entityId), "Entity deleted"),
  );

  server.registerTool(
    "homebox_duplicate_entity",
    {
      title: "Duplicate Entity",
      description: "Duplicate entity via POST /api/v1/entities/{id}/duplicate.",
      inputSchema: { ...collectionInput, entityId, body: jsonObject.describe("Duplicate options: copyAttachments, copyCustomFields, copyMaintenance, copyPrefix.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.duplicateEntity(tokenFrom(args, state), args.entityId, args.body as JsonObject), "Entity duplicated"),
  );

  server.registerTool(
    "homebox_get_entity_path",
    {
      title: "Get Entity Path",
      description: "Get full path for entity via GET /api/v1/entities/{id}/path.",
      inputSchema: { ...collectionInput, entityId },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getEntityPath(tokenFrom(args, state), args.entityId), "Entity path loaded"),
  );

  registerEntityAttachmentTools(server, state);
  registerEntityMaintenanceTools(server, state);
  registerEntityTypeTools(server, state);
  registerEntityTemplateTools(server, state);
}

function registerEntityAttachmentTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_list_entity_attachments",
    {
      title: "List Entity Attachments",
      description: "List attachments by reading GET /api/v1/entities/{id}.",
      inputSchema: { ...collectionInput, entityId },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listEntityAttachments(tokenFrom(args, state), args.entityId), "Entity attachments loaded"),
  );

  server.registerTool(
    "homebox_upload_entity_attachment",
    {
      title: "Upload Entity Attachment",
      description: "Upload file attachment via POST /api/v1/entities/{id}/attachments using multipart field file. Pass base64 with fileName, or filePath confined to HOMEBOX_MCP_LOCAL_FILE_ROOT; filePath is streamed from disk and keeps file content out of the model context.",
      inputSchema: { ...collectionInput, entityId, ...attachmentUploadInput, type: z.string().min(1).optional(), primary: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      toolResult(
        async () => {
          const file = attachmentUploadPayload(args);
          return state.homebox.uploadEntityAttachment({
            token: tokenFrom(args, state),
            entityId: args.entityId,
            fileName: file.fileName,
            base64: file.base64,
            filePath: file.filePath,
            contentType: args.contentType,
            type: args.type,
            primary: args.primary,
          });
        },
        "Entity attachment uploaded",
      ),
  );

  server.registerTool(
    "homebox_create_external_entity_attachment",
    {
      title: "Create External Entity Attachment",
      description: "Link external document or URL via POST /api/v1/entities/{id}/attachments/external.",
      inputSchema: { ...collectionInput, entityId, body: jsonObject.describe("External reference payload: attachment_type, external_id, source_type, title.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createExternalEntityAttachment(tokenFrom(args, state), args.entityId, args.body as JsonObject), "External entity attachment created"),
  );

  server.registerTool(
    "homebox_download_entity_attachment",
    {
      title: "Download Entity Attachment",
      description: "Download entity attachment via GET /api/v1/entities/{id}/attachments/{attachmentId}; returns base64 within configured size limit. For image content types, returns image content viewable by multimodal models. Set saveTo or saveDirectory to write the file beneath HOMEBOX_MCP_LOCAL_FILE_ROOT instead and keep base64 out of the model context.",
      inputSchema: { ...collectionInput, entityId, attachmentId, ...saveDownloadInput },
      outputSchema: downloadedEntityAttachmentOutput,
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => downloadWithOptionalSave(
          state,
          () => state.homebox.downloadEntityAttachment(tokenFrom(args, state), args.entityId, args.attachmentId),
          args,
          () => state.homebox.downloadEntityAttachmentToFile(tokenFrom(args, state), args.entityId, args.attachmentId, args),
        ),
        "Entity attachment downloaded",
      ),
  );

  server.registerTool(
    "homebox_update_entity_attachment",
    {
      title: "Update Entity Attachment",
      description: "Update entity attachment metadata via PUT /api/v1/entities/{id}/attachments/{attachmentId}.",
      inputSchema: { ...collectionInput, entityId, attachmentId, body: jsonObject.describe("Attachment update payload: primary, title, type. Omitted fields keep their value.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateEntityAttachment(tokenFrom(args, state), args.entityId, args.attachmentId, args.body as JsonObject), "Entity attachment updated"),
  );

  server.registerTool(
    "homebox_delete_entity_attachment",
    {
      title: "Delete Entity Attachment",
      description: "Delete entity attachment via DELETE /api/v1/entities/{id}/attachments/{attachmentId}.",
      inputSchema: { ...collectionInput, entityId, attachmentId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteEntityAttachment(tokenFrom(args, state), args.entityId, args.attachmentId), "Entity attachment deleted"),
  );
}

function registerEntityMaintenanceTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_list_entity_maintenance",
    {
      title: "List Entity Maintenance",
      description: "List maintenance log for one entity via GET /api/v1/entities/{id}/maintenance.",
      inputSchema: { ...collectionInput, entityId, status: z.enum(["scheduled", "completed", "both"]).optional() },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listEntityMaintenance(tokenFrom(args, state), args.entityId, args.status), "Entity maintenance loaded"),
  );

  server.registerTool(
    "homebox_create_entity_maintenance",
    {
      title: "Create Entity Maintenance",
      description: "Create maintenance entry via POST /api/v1/entities/{id}/maintenance.",
      inputSchema: { ...collectionInput, entityId, body: jsonObject.describe("Maintenance create payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createEntityMaintenance(tokenFrom(args, state), args.entityId, args.body as JsonObject), "Entity maintenance created"),
  );
}

function registerEntityTypeTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_list_entity_types",
    {
      title: "List Entity Types",
      description: "List entity types via GET /api/v1/entity-types.",
      inputSchema: { ...collectionInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listEntityTypes(tokenFrom(args, state)), "Entity types loaded"),
  );

  server.registerTool(
    "homebox_create_entity_type",
    {
      title: "Create Entity Type",
      description: "Create entity type via POST /api/v1/entity-types.",
      inputSchema: { ...collectionInput, body: jsonObject.describe("Entity type create payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createEntityType(tokenFrom(args, state), args.body as JsonObject), "Entity type created"),
  );

  server.registerTool(
    "homebox_update_entity_type",
    {
      title: "Update Entity Type",
      description: "Update entity type via PUT /api/v1/entity-types/{id}.",
      inputSchema: { ...collectionInput, entityTypeId, body: jsonObject.describe("Entity type update payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateEntityType(tokenFrom(args, state), args.entityTypeId, args.body as JsonObject), "Entity type updated"),
  );

  server.registerTool(
    "homebox_delete_entity_type",
    {
      title: "Delete Entity Type",
      description: "Delete entity type via DELETE /api/v1/entity-types/{id}.",
      inputSchema: { ...collectionInput, entityTypeId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteEntityType(tokenFrom(args, state), args.entityTypeId), "Entity type deleted"),
  );
}

function registerEntityTemplateTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_list_entity_templates",
    {
      title: "List Entity Templates",
      description: "List entity templates via GET /api/v1/templates.",
      inputSchema: { ...collectionInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listEntityTemplates(tokenFrom(args, state)), "Entity templates loaded"),
  );

  server.registerTool(
    "homebox_create_entity_template",
    {
      title: "Create Entity Template",
      description: "Create entity template via POST /api/v1/templates.",
      inputSchema: { ...collectionInput, body: jsonObject.describe("Entity template create payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createEntityTemplate(tokenFrom(args, state), args.body as JsonObject), "Entity template created"),
  );

  server.registerTool(
    "homebox_get_entity_template",
    {
      title: "Get Entity Template",
      description: "Get entity template via GET /api/v1/templates/{id}.",
      inputSchema: { ...collectionInput, templateId },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getEntityTemplate(tokenFrom(args, state), args.templateId), "Entity template loaded"),
  );

  server.registerTool(
    "homebox_update_entity_template",
    {
      title: "Update Entity Template",
      description: "Update entity template via PUT /api/v1/templates/{id}.",
      inputSchema: { ...collectionInput, templateId, body: jsonObject.describe("Entity template update payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateEntityTemplate(tokenFrom(args, state), args.templateId, args.body as JsonObject), "Entity template updated"),
  );

  server.registerTool(
    "homebox_delete_entity_template",
    {
      title: "Delete Entity Template",
      description: "Delete entity template via DELETE /api/v1/templates/{id}.",
      inputSchema: { ...collectionInput, templateId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteEntityTemplate(tokenFrom(args, state), args.templateId), "Entity template deleted"),
  );

  server.registerTool(
    "homebox_create_entity_from_template",
    {
      title: "Create Entity From Template",
      description: "Create entity from template via POST /api/v1/templates/{id}/create-item.",
      inputSchema: { ...collectionInput, templateId, body: jsonObject.describe("Create-from-template payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createEntityFromTemplate(tokenFrom(args, state), args.templateId, args.body as JsonObject), "Entity created from template"),
  );
}

function registerAttachmentTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_list_attachments",
    {
      title: "List Item Attachments",
      description: "List attachments for a Homebox item by reading item detail.",
      inputSchema: { ...collectionInput, itemId },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listAttachments(tokenFrom(args, state), args.itemId), "Attachments loaded"),
  );

  server.registerTool(
    "homebox_download_attachment",
    {
      title: "Download Attachment",
      description: "Download an attachment and return base64 content within configured size limit. For image attachments, returns image content viewable by multimodal models. Set saveTo or saveDirectory to write the file beneath HOMEBOX_MCP_LOCAL_FILE_ROOT instead and keep base64 out of the model context.",
      inputSchema: { ...collectionInput, itemId, attachmentId, ...saveDownloadInput },
      outputSchema: downloadedAttachmentOutput,
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => downloadWithOptionalSave(
          state,
          () => state.homebox.downloadAttachment(tokenFrom(args, state), args.itemId, args.attachmentId),
          args,
          () => state.homebox.downloadAttachmentToFile(tokenFrom(args, state), args.itemId, args.attachmentId, args),
        ),
        "Attachment downloaded",
      ),
  );

  server.registerTool(
    "homebox_upload_attachment",
    {
      title: "Upload Attachment",
      description: "Upload a file as a Homebox item attachment. Pass base64 with fileName, or filePath confined to HOMEBOX_MCP_LOCAL_FILE_ROOT; filePath is streamed from disk and keeps file content out of the model context. If primary=true and contentType is image/jpeg or image/png, Homebox sets it as the primary item photo and may generate its own thumbnail. Do not upload externally generated thumbnails as primary photos unless the user explicitly wants the small image.",
      inputSchema: {
        ...collectionInput,
        itemId,
        ...attachmentUploadInput,
        primary: z.boolean().optional().describe("Set uploaded attachment as primary item photo when supported by Homebox."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      toolResult(
        async () => {
          const file = attachmentUploadPayload(args);
          return state.homebox.uploadAttachment({
            token: tokenFrom(args, state),
            itemId: args.itemId,
            fileName: file.fileName,
            base64: file.base64,
            filePath: file.filePath,
            contentType: args.contentType,
            primary: args.primary,
          });
        },
        "Attachment uploaded",
      ),
  );

  server.registerTool(
    "homebox_delete_attachment",
    {
      title: "Delete Attachment",
      description: "Delete a Homebox item attachment.",
      inputSchema: { ...collectionInput, itemId, attachmentId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteAttachment(tokenFrom(args, state), args.itemId, args.attachmentId), "Attachment deleted"),
  );

  server.registerTool(
    "homebox_set_primary_attachment",
    {
      title: "Set Primary Attachment",
      description: "Set an attachment as the primary attachment/photo for an item.",
      inputSchema: { ...collectionInput, itemId, attachmentId },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.setPrimaryAttachment(tokenFrom(args, state), args.itemId, args.attachmentId), "Primary attachment set"),
  );
}

function registerWorkflowTools(server: ToolRegistrar, state: ToolState): void {
  const imageUrl = z.string().url().optional().describe("Direct image file URL only. Must return image/jpeg, image/png or image/webp. Do NOT pass product page URLs (Amazon /dp/..., AliExpress /item/...) — store those in sourceUrls/notes instead. This URL field does not accept local paths; use opt-in filePath when HOMEBOX_MCP_LOCAL_FILE_ROOT is configured.");

  server.registerTool(
    "homebox_resolve_tags",
    {
      title: "Resolve Tags",
      description: "Resolve Homebox tag names into tagIds. Exact/case-sensitive names are preferred by Homebox; this tool dedupes and matches case-insensitively when needed. Can optionally create missing tags via /api/v1/tags.",
      inputSchema: {
        ...collectionInput,
        labels: z.array(z.string().min(1)).optional().default([]).describe("Tag names to resolve. Alias: names."),
        names: z.array(z.string().min(1)).optional().describe("Alias for labels."),
        createMissing: z.boolean().optional().default(false),
        dryRun: z.boolean().optional().default(false),
      },
      outputSchema: tagResolutionOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => resolveTags(state.homebox, tokenFrom(args, state), { labels: args.labels.length > 0 ? args.labels : args.names, createMissing: args.createMissing, dryRun: args.dryRun }), "Tags resolved"),
  );

  server.registerTool(
    "homebox_resolve_location",
    {
      title: "Resolve Location",
      description: "Resolve a Homebox location name/path into locationId. Defaults to createMissing=false for lookup-only workflows. Use homebox_find_or_create_location when missing path segments should be created by default.",
      inputSchema: {
        ...collectionInput,
        name: z.string().min(1).describe("Location name or path like Garage/Shelf."),
        parentId: z.string().min(1).optional(),
        createMissing: z.boolean().optional().default(false),
        dryRun: z.boolean().optional().default(false),
      },
      outputSchema: locationResolutionOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => findOrCreateLocation(state.homebox, tokenFrom(args, state), { locationName: args.name, parentId: args.parentId, createMissing: args.createMissing, dryRun: args.dryRun }), "Location resolved"),
  );

  server.registerTool(
    "homebox_find_or_create_location",
    {
      title: "Find Or Create Location",
      description: "Find a Homebox location by name/path and optionally create missing path segments. Defaults to createMissing=true. Use homebox_resolve_location for lookup-only resolution.",
      inputSchema: {
        ...collectionInput,
        locationName: z.string().min(1).describe("Location name or path like Garage/Shelf."),
        parentId: z.string().min(1).optional(),
        createMissing: z.boolean().optional().default(true),
        dryRun: z.boolean().optional().default(false),
      },
      outputSchema: locationResolutionOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => findOrCreateLocation(state.homebox, tokenFrom(args, state), args), "Location resolved"),
  );

  server.registerTool(
    "homebox_create_item_full",
    {
      title: "Create Item Full",
      description: [
        "Workflow create: resolves tags/location, stores external refs as custom fields, creates item, then optionally uploads a primary photo from a public URL.",
        "If a step fails after Homebox has created the item, the result still contains itemId plus errors[] with the failed stage. Do NOT call this tool again for that item, because that creates a duplicate. Finish it with homebox_update_item (stage details) or homebox_ensure_primary_photo (stage photo).",
        "Accepted item fields include name, description, quantity, purchaseTime, purchaseFrom, purchasePrice, manufacturer, modelNumber, serialNumber, notes, labels, externalAssetId, orderId, sourceUrls and photoUrl. photoUrl must be a direct image file URL (image/jpeg, image/png or image/webp) — do NOT pass product page URLs; store those in sourceUrls instead. Local photo paths are not supported.",
        itemUiApiMapping,
        v027Notes,
        purchaseImportWorkflow,
      ].join("\n\n"),
      inputSchema: { ...collectionInput, ...itemWorkflowInput },
      outputSchema: createItemFullOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => createItemFull(state.homebox, tokenFrom(args, state), args as ItemWorkflowInput), createItemFullMessage),
  );

  server.registerTool(
    "homebox_upload_primary_photo_from_file",
    {
      title: "Upload Primary Photo",
      description: "Upload a new attachment and set it as the primary item photo from a direct image file URL, opt-in local file path, or base64. filePath is disabled unless HOMEBOX_MCP_LOCAL_FILE_ROOT is configured and is confined beneath that root. imageUrl/photoUrl must point directly to an image file and return image/jpeg, image/png or image/webp. Do NOT pass HTML product pages such as Amazon /dp/... or AliExpress /item/... URLs — those belong in sourceUrls/notes, not as photoUrl. Use full-size product photo, not an externally generated thumbnail, unless the user explicitly wants the small image. IMPORTANT: this tool ALWAYS adds a new attachment — it does NOT replace existing primary photos. Repeated calls produce duplicate photo attachments. For idempotent set-primary use homebox_ensure_primary_photo. For replace-then-cleanup use homebox_replace_primary_photo (default deletes previous primary).",
      inputSchema: {
        ...collectionInput,
        itemId,
        imageUrl,
        photoUrl: imageUrl.describe("Alias for imageUrl. Must be a direct image file URL, not a product page."),
        fileName: z.string().min(1).optional(),
        base64: z.string().min(1).optional().describe("Direct base64 fallback. Do not pass local file paths."),
        filePath: z.string().min(1).optional().describe("Opt-in server-local image path. Disabled unless HOMEBOX_MCP_LOCAL_FILE_ROOT is configured; resolved path must remain beneath that root."),
        contentType: z.string().min(1).optional(),
      },
      outputSchema: photoUploadOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => uploadPrimaryPhoto(state.homebox, tokenFrom(args, state), { itemId: args.itemId, imageUrl: args.imageUrl ?? args.photoUrl, fileName: args.fileName, base64: args.base64, filePath: args.filePath, contentType: args.contentType }),
        "Primary photo uploaded",
      ),
  );

  server.registerTool(
    "homebox_replace_primary_photo",
    {
      title: "Replace Primary Photo",
      description: "Upload a new primary item photo and delete the previous primary attachment by default. Accepts a direct image file URL, opt-in local filePath, or base64. filePath is disabled unless HOMEBOX_MCP_LOCAL_FILE_ROOT is configured and is confined beneath that root. imageUrl/photoUrl must point directly to an image file and return image/jpeg, image/png or image/webp. Do NOT pass HTML product pages such as Amazon /dp/... or AliExpress /item/... — store product page URLs in sourceUrls/notes instead. deletePreviousPrimary defaults to true (safer for agents); set to false to keep old primary as a regular attachment. For idempotent dedupe-by-URL/title/hash prefer homebox_ensure_primary_photo. Use a full-size product image, not a generated thumbnail, unless explicitly requested.",
      inputSchema: {
        ...collectionInput,
        itemId,
        imageUrl,
        photoUrl: imageUrl.describe("Alias for imageUrl. Must be a direct image file URL, not a product page."),
        fileName: z.string().min(1).optional(),
        base64: z.string().min(1).optional().describe("Direct base64 fallback. Do not pass local file paths."),
        filePath: z.string().min(1).optional().describe("Opt-in server-local image path. Disabled unless HOMEBOX_MCP_LOCAL_FILE_ROOT is configured; resolved path must remain beneath that root."),
        contentType: z.string().min(1).optional(),
        deletePreviousPrimary: z.boolean().optional().default(true),
      },
      outputSchema: replacePhotoOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => replacePrimaryPhoto(state.homebox, tokenFrom(args, state), { itemId: args.itemId, imageUrl: args.imageUrl ?? args.photoUrl, fileName: args.fileName, base64: args.base64, filePath: args.filePath, contentType: args.contentType, deletePreviousPrimary: args.deletePreviousPrimary }),
        "Primary photo replaced",
      ),
  );

  server.registerTool(
    "homebox_ensure_primary_photo",
    {
      title: "Ensure Primary Photo",
      description: "Idempotent primary photo setter. Fetches existing attachments first and reuses a photo by dedupeMode: name-and-hash (default) narrows by title then confirms SHA-256, name trusts the title, hash checks every photo, none always uploads. Otherwise uploads one from imageUrl, opt-in local filePath, or base64. filePath is disabled unless HOMEBOX_MCP_LOCAL_FILE_ROOT is configured and is confined beneath that root. WARNING: cleanupDuplicates=true deletes other duplicate photo attachments after setting primary, so this tool is marked destructive. imageUrl/photoUrl must be a direct image file URL (image/jpeg, image/png or image/webp), not a product page.",
      inputSchema: {
        ...collectionInput,
        itemId,
        imageUrl,
        photoUrl: imageUrl.describe("Alias for imageUrl. Must be a direct image file URL, not a product page."),
        fileName: z.string().min(1).optional(),
        base64: z.string().min(1).optional().describe("Direct base64 fallback. Do not pass local file paths."),
        filePath: z.string().min(1).optional().describe("Opt-in server-local image path. Disabled unless HOMEBOX_MCP_LOCAL_FILE_ROOT is configured; resolved path must remain beneath that root."),
        contentType: z.string().min(1).optional(),
        dedupe: z.boolean().optional().default(true).describe("When false, disable deduplication entirely."),
        dedupeMode: z.enum(["name-and-hash", "name", "hash", "none"]).optional().default("name-and-hash").describe("Deduplication strategy: name-and-hash (default) narrows by title then confirms SHA-256; name trusts the title; hash checks every photo; none always uploads."),
        cleanupDuplicates: z.boolean().optional().default(false).describe("When true, also run homebox_cleanup_duplicate_photos after setting primary."),
      },
      outputSchema: ensurePrimaryPhotoOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => ensurePrimaryPhoto(state.homebox, tokenFrom(args, state), { itemId: args.itemId, imageUrl: args.imageUrl ?? args.photoUrl, fileName: args.fileName, base64: args.base64, filePath: args.filePath, contentType: args.contentType, dedupe: args.dedupe, dedupeMode: args.dedupeMode, cleanupDuplicates: args.cleanupDuplicates }),
        "Primary photo ensured",
      ),
  );

  server.registerTool(
    "homebox_cleanup_duplicate_photos",
    {
      title: "Cleanup Duplicate Photos",
      description: "Remove duplicate photo attachments for an entity. Groups photos by title+mimeType and always keeps one attachment per duplicate group. keepPrimary=true (default) prefers the current primary as that group's keeper; false only disables that preference and still keeps one. Useful after repeated homebox_upload_primary_photo_from_file calls.",
      inputSchema: {
        ...collectionInput,
        itemId,
        keepPrimary: z.boolean().optional().default(true).describe("Prefer the current primary as duplicate-group keeper. false still keeps one attachment per group; it only disables primary preference."),
      },
      outputSchema: cleanupDuplicatePhotosOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => cleanupDuplicatePhotos(state.homebox, tokenFrom(args, state), { itemId: args.itemId, keepPrimary: args.keepPrimary }),
        "Duplicate photos cleaned up",
      ),
  );

  server.registerTool(
    "homebox_upsert_items_bulk",
    {
      title: "Bulk Upsert Items",
      description: [
        "Create/update many purchase/import items in one call. An entry updates an existing item when the External Asset ID matches, else when Order ID and name both match, else when the name matches; dedupeBy limits which keys are used. An item that carries a different External Asset ID or Order ID is never matched by a weaker key, so products of one order stay separate. An item that has such an identifier is not matched by name when the entry has none of them; the entry becomes a new item with a warning. An entry that repeats an earlier entry of the same call is reported in errors and not written. An errors entry with itemId means the item exists but the named stage (details or photo) failed. Resolves location/tags, stores external refs as custom fields, uploads direct image file URLs as photos, and returns a report.",
        "Each item accepts name, description, quantity, purchaseTime, purchaseFrom, purchasePrice, manufacturer, modelNumber, serialNumber, notes, labels, externalAssetId, orderId, sourceUrls and photoUrl. photoUrl must be a direct image file URL (image/jpeg, image/png or image/webp) — do NOT pass product page URLs; store those in sourceUrls instead. Local photo paths are not supported.",
        itemUiApiMapping,
        v027Notes,
      ].join("\n\n"),
      inputSchema: bulkUpsertInput,
      outputSchema: bulkUpsertOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => upsertItemsBulk(state.homebox, tokenFrom(args, state), args as BulkUpsertInput), bulkMessage("Bulk upsert")),
  );

  server.registerTool(
    "homebox_import_items_bulk",
    {
      title: "Import Items Bulk",
      description: [
        "Import many purchase items in one call, optimized for sources such as AliExpress orders. Alias for homebox_upsert_items_bulk with the same matching and error rules; prefer this over manual orchestration.",
        "Each item accepts name, description, quantity, purchaseTime, purchaseFrom, purchasePrice, manufacturer, modelNumber, serialNumber, notes, labels, externalAssetId, orderId, sourceUrls and photoUrl. photoUrl must be a direct image file URL (image/jpeg, image/png or image/webp) — do NOT pass product page URLs; store those in sourceUrls instead. Local photo paths are not supported.",
        itemUiApiMapping,
        v027Notes,
      ].join("\n\n"),
      inputSchema: bulkUpsertInput,
      outputSchema: bulkUpsertOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => upsertItemsBulk(state.homebox, tokenFrom(args, state), args as BulkUpsertInput), bulkMessage("Bulk import")),
  );
}

function registerLocationAndFieldTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_list_locations",
    {
      title: "List Locations",
      description: "List Homebox locations.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listLocations(tokenFrom(args, state)), "Locations loaded"),
  );

  server.registerTool(
    "homebox_create_location",
    {
      title: "Create Location",
      description: "Create a Homebox location. Without body.entityTypeId the default location entity type of the collection is used.",
      inputSchema: { ...collectionInput, body: jsonObject },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createLocation(tokenFrom(args, state), args.body as JsonObject), "Location created"),
  );

  server.registerTool(
    "homebox_update_location",
    {
      title: "Update Location",
      description: "Safely update a Homebox location using GET-merge-PUT so parent, tags and custom fields are preserved.",
      inputSchema: { ...collectionInput, locationId, body: jsonObject },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateLocation(tokenFrom(args, state), args.locationId, args.body as JsonObject), "Location updated"),
  );

  server.registerTool(
    "homebox_delete_location",
    {
      title: "Delete Location",
      description: "Delete a Homebox location.",
      inputSchema: { ...collectionInput, locationId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteLocation(tokenFrom(args, state), args.locationId), "Location deleted"),
  );

  server.registerTool(
    "homebox_list_tags",
    {
      title: "List Tags",
      description: "List Homebox tags.",
      inputSchema: { ...collectionInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listTags(tokenFrom(args, state)), "Tags loaded"),
  );

  server.registerTool(
    "homebox_list_custom_fields",
    {
      title: "List Custom Fields",
      description: "List Homebox item custom field definitions.",
      inputSchema: { ...collectionInput },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listCustomFields(tokenFrom(args, state)), "Custom fields loaded"),
  );

  server.registerTool(
    "homebox_list_custom_field_values",
    {
      title: "List Custom Field Values",
      description: "List distinct values for one Homebox custom field. The field query parameter is required.",
      inputSchema: { ...collectionInput, field: z.string().min(1).describe("Custom field name, e.g. one value from homebox_list_custom_fields.") },
      outputSchema: arrayDataOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listCustomFieldValues(tokenFrom(args, state), args.field), "Custom field values loaded"),
  );
}

function registerTagTools(server: ToolRegistrar, state: ToolState): void {
  const tagId = z.string().min(1).describe("Homebox tag ID.");

  server.registerTool(
    "homebox_get_tag",
    {
      title: "Get Tag",
      description: "Get a Homebox tag by ID via GET /api/v1/tags/{id}.",
      inputSchema: { ...collectionInput, tagId },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getTag(tokenFrom(args, state), args.tagId), "Tag loaded"),
  );

  server.registerTool(
    "homebox_update_tag",
    {
      title: "Update Tag",
      description: "Update a Homebox tag via PUT /api/v1/tags/{id}. Payload may include name, color, icon, parentId.",
      inputSchema: { ...collectionInput, tagId, body: jsonObject.describe("Tag update payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateTag(tokenFrom(args, state), args.tagId, args.body as JsonObject), "Tag updated"),
  );

  server.registerTool(
    "homebox_delete_tag",
    {
      title: "Delete Tag",
      description: "Delete a Homebox tag by ID via DELETE /api/v1/tags/{id}.",
      inputSchema: { ...collectionInput, tagId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteTag(tokenFrom(args, state), args.tagId), "Tag deleted"),
  );
}

function registerGroupTools(server: ToolRegistrar, state: ToolState): void {
  const invitationId = z.string().min(1).describe("Homebox group invitation ID.");
  const userId = z.string().min(1).describe("Homebox user ID.");

  server.registerTool(
    "homebox_get_group",
    {
      title: "Get Group",
      description: "Get a Homebox group/collection via GET /api/v1/groups.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getGroup(tokenFrom(args, state)), "Group loaded"),
  );

  server.registerTool(
    "homebox_update_group",
    {
      title: "Update Group",
      description: "Update a Homebox group/collection via PUT /api/v1/groups. Requires the group owner role; members receive 403. Payload: name, currency, etc.",
      inputSchema: { ...collectionInput, body: jsonObject.describe("Group update payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateGroup(tokenFrom(args, state), args.body as JsonObject), "Group updated"),
  );

  server.registerTool(
    "homebox_create_group",
    {
      title: "Create Group",
      description: "Create a new Homebox group/collection via POST /api/v1/groups.",
      inputSchema: { ...authInput, body: jsonObject.describe("Group create payload: name, currency.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createGroup(tokenFrom(args, state), args.body as JsonObject), "Group created"),
  );

  server.registerTool(
    "homebox_delete_group",
    {
      title: "Delete Group",
      description: "Delete a Homebox group/collection via DELETE /api/v1/groups. Irreversible. Pass collectionId: without it, the user's default collection is deleted. Requires the group owner role; members receive 403.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteGroup(tokenFrom(args, state)), "Group deleted"),
  );

  server.registerTool(
    "homebox_list_group_invitations",
    {
      title: "List Group Invitations",
      description: "List pending invitations for a Homebox group via GET /api/v1/groups/invitations.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listGroupInvitations(tokenFrom(args, state)), "Group invitations loaded"),
  );

  server.registerTool(
    "homebox_create_group_invitation",
    {
      title: "Create Group Invitation",
      description: "Create a group invitation via POST /api/v1/groups/invitations. Requires the group owner role; members receive 403.",
      inputSchema: { ...collectionInput, body: jsonObject.describe("Invitation payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createGroupInvitation(tokenFrom(args, state), args.body as JsonObject), "Group invitation created"),
  );

  server.registerTool(
    "homebox_accept_group_invitation",
    {
      title: "Accept Group Invitation",
      description: "Accept a group invitation via POST /api/v1/groups/invitations/{id}.",
      inputSchema: { ...authInput, invitationId, body: jsonObject.optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.acceptGroupInvitation(tokenFrom(args, state), args.invitationId, args.body as JsonObject | undefined), "Group invitation accepted"),
  );

  server.registerTool(
    "homebox_delete_group_invitation",
    {
      title: "Delete Group Invitation",
      description: "Delete a group invitation via DELETE /api/v1/groups/invitations/{id}. Requires the group owner role; members receive 403.",
      inputSchema: { ...collectionInput, invitationId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteGroupInvitation(tokenFrom(args, state), args.invitationId), "Group invitation deleted"),
  );

  server.registerTool(
    "homebox_list_group_members",
    {
      title: "List Group Members",
      description: "List members of a Homebox group via GET /api/v1/groups/members.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listGroupMembers(tokenFrom(args, state)), "Group members loaded"),
  );

  server.registerTool(
    "homebox_remove_group_member",
    {
      title: "Remove Group Member",
      description: "Remove a user from a Homebox group via DELETE /api/v1/groups/members/{userId}. Requires the group owner role; members receive 403.",
      inputSchema: { ...collectionInput, userId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.removeGroupMember(tokenFrom(args, state), args.userId), "Group member removed"),
  );

  server.registerTool(
    "homebox_list_group_statistics",
    {
      title: "List Group Statistics",
      description: "Get statistics for a Homebox group via GET /api/v1/groups/statistics.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listGroupStatistics(tokenFrom(args, state)), "Group statistics loaded"),
  );

  server.registerTool(
    "homebox_list_location_statistics",
    {
      title: "List Location Statistics",
      description: "Get location statistics for a Homebox group via GET /api/v1/groups/statistics/locations.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listLocationStatistics(tokenFrom(args, state)), "Location statistics loaded"),
  );

  server.registerTool(
    "homebox_list_purchase_price_statistics",
    {
      title: "List Purchase Price Statistics",
      description: "Get purchase price statistics for a Homebox group via GET /api/v1/groups/statistics/purchase-price.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listPurchasePriceStatistics(tokenFrom(args, state)), "Purchase price statistics loaded"),
  );

  server.registerTool(
    "homebox_list_tag_statistics",
    {
      title: "List Tag Statistics",
      description: "Get tag statistics for a Homebox group via GET /api/v1/groups/statistics/tags.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listTagStatistics(tokenFrom(args, state)), "Tag statistics loaded"),
  );

  server.registerTool(
    "homebox_list_group_exports",
    {
      title: "List Group Exports",
      description: "List collection export jobs for a Homebox group via GET /api/v1/group/exports.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listGroupExports(tokenFrom(args, state)), "Group exports loaded"),
  );

  server.registerTool(
    "homebox_start_group_export",
    {
      title: "Start Group Export",
      description: "Start a collection ZIP export job via POST /api/v1/group/exports. Includes attachments, tags and entities.",
      inputSchema: { ...collectionInput, body: jsonObject.optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.startGroupExport(tokenFrom(args, state), args.body as JsonObject | undefined), "Group export started"),
  );

  server.registerTool(
    "homebox_get_group_export",
    {
      title: "Get Group Export",
      description: "Get a collection export job status via GET /api/v1/group/exports/{id}.",
      inputSchema: { ...collectionInput, exportId: z.string().min(1).describe("Homebox group export job ID.") },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getGroupExport(tokenFrom(args, state), args.exportId), "Group export loaded"),
  );

  server.registerTool(
    "homebox_delete_group_export",
    {
      title: "Delete Group Export",
      description: "Delete a collection export job via DELETE /api/v1/group/exports/{id}.",
      inputSchema: { ...collectionInput, exportId: z.string().min(1).describe("Homebox group export job ID.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteGroupExport(tokenFrom(args, state), args.exportId), "Group export deleted"),
  );

  server.registerTool(
    "homebox_download_group_export_artifact",
    {
      title: "Download Group Export Artifact",
      description: "Download a collection export ZIP artifact via GET /api/v1/group/exports/{id}/download. Returns base64 within configured size limit.",
      inputSchema: { ...collectionInput, exportId: z.string().min(1).describe("Homebox group export job ID.") },
      outputSchema: downloadedGroupExportOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.downloadGroupExportArtifact(tokenFrom(args, state), args.exportId), "Group export artifact downloaded"),
  );

  server.registerTool(
    "homebox_import_group_zip",
    {
      title: "Import Group ZIP",
      description: "Import a collection ZIP (entities, attachments, tags) into a group via POST /api/v1/group/import. Receiving collection must be empty.",
      inputSchema: { ...collectionInput, ...base64FileInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => state.homebox.importGroupZip({ token: tokenFrom(args, state), fileName: args.fileName, base64: args.base64, contentType: args.contentType }),
        "Group ZIP imported",
      ),
  );
}

function registerActionsTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_action_create_missing_thumbnails",
    {
      title: "Create Missing Thumbnails",
      description: "Trigger thumbnail generation for attachments missing them via POST /api/v1/actions/create-missing-thumbnails.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createMissingThumbnails(tokenFrom(args, state)), "Action completed"),
  );

  server.registerTool(
    "homebox_action_ensure_asset_ids",
    {
      title: "Ensure Asset IDs",
      description: "Assign asset IDs to entities that are missing them via POST /api/v1/actions/ensure-asset-ids.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.ensureAssetIds(tokenFrom(args, state)), "Action completed"),
  );

  server.registerTool(
    "homebox_action_ensure_import_refs",
    {
      title: "Ensure Import Refs",
      description: "Assign import refs to entities that are missing them via POST /api/v1/actions/ensure-import-refs.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.ensureImportRefs(tokenFrom(args, state)), "Action completed"),
  );

  server.registerTool(
    "homebox_action_set_primary_photos",
    {
      title: "Set Primary Photos",
      description: "Promote the first photo attachment to primary when no primary is set, via POST /api/v1/actions/set-primary-photos.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.setPrimaryPhotos(tokenFrom(args, state)), "Action completed"),
  );

  server.registerTool(
    "homebox_action_wipe_inventory",
    {
      title: "Wipe Inventory",
      description: "DANGEROUS. Wipe the inventory of a collection via POST /api/v1/actions/wipe-inventory. Without collectionId, the user's default collection is wiped. Optionally wipe labels/locations/maintenance via the body. Irreversible.",
      inputSchema: { ...collectionInput, body: jsonObject.optional().describe("Wipe options: wipeLabels, wipeLocations, wipeMaintenance (booleans).") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.wipeInventory(tokenFrom(args, state), args.body as JsonObject | undefined), "Inventory wiped"),
  );

  server.registerTool(
    "homebox_action_zero_item_time_fields",
    {
      title: "Zero Out Time Fields",
      description: "Zero out empty time fields on entities via POST /api/v1/actions/zero-item-time-fields.",
      inputSchema: { ...collectionInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.zeroItemTimeFields(tokenFrom(args, state)), "Action completed"),
  );
}

function registerReportingTools(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_bill_of_materials",
    {
      title: "Export Bill of Materials",
      description: "Export the bill of materials of a group via GET /api/v1/reporting/bill-of-materials. Returns base64 (and text when textual).",
      inputSchema: { ...collectionInput },
      outputSchema: downloadedFileOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.billOfMaterials(tokenFrom(args, state)), "Bill of materials exported"),
  );
}

function registerUserTools(server: ToolRegistrar, state: ToolState): void {
  const apiKeyId = z.string().min(1).describe("Homebox API key ID.");

  server.registerTool(
    "homebox_logout_homebox",
    {
      title: "Logout Homebox Token",
      description: "Logout the current Homebox user token on the Homebox server via POST /api/v1/users/logout. Does not remove the local MCP session; use homebox_logout for that.",
      inputSchema: { ...authInput },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.logout(tokenFrom(args, state)), "Homebox token logged out"),
  );

  server.registerTool(
    "homebox_logout_all_homebox",
    {
      title: "Logout All Homebox Sessions",
      description: "Revoke every Homebox session token for the current user via POST /api/v1/users/logout/all. Includes the current session; API keys are unaffected. The local MCP session remains until homebox_logout.",
      inputSchema: { ...authInput },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.logoutAll(tokenFrom(args, state)), "All Homebox sessions revoked"),
  );

  server.registerTool(
    "homebox_register_user",
    {
      title: "Register Homebox User",
      description: "Register a Homebox user via POST /api/v1/users/register. Requires local login to be enabled on the Homebox server. Returns 204 on success.",
      inputSchema: {
        groupToken: z.string().min(1).optional().describe("Optional group invitation token. Sent to Homebox as token."),
        name: z.string().min(1).describe("User name."),
        email: z.string().email().describe("User email."),
        password: z.string().min(1).describe("User password."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.registerUser({ token: args.groupToken, name: args.name, email: args.email, password: args.password }), "User registered"),
  );

  server.registerTool(
    "homebox_forgot_password",
    {
      title: "Forgot Password",
      description: "Request a Homebox password reset email via POST /api/v1/users/forgot-password. Returns 204 whether or not the email exists.",
      inputSchema: { email: z.string().email().describe("Account email.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.forgotPassword({ email: args.email }), "Password reset requested"),
  );

  server.registerTool(
    "homebox_reset_password",
    {
      title: "Reset Password",
      description: "Reset a Homebox password with a reset token via POST /api/v1/users/reset-password. Token minimum 20 characters, password minimum 6. Returns 204.",
      inputSchema: {
        token: z.string().min(20).describe("Password reset token from the email."),
        password: z.string().min(6).describe("New password."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.resetPassword({ token: args.token, password: args.password }), "Password reset"),
  );

  server.registerTool(
    "homebox_get_user_self",
    {
      title: "Get User Self",
      description: "Get the current Homebox user via GET /api/v1/users/self.",
      inputSchema: { ...authInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getUserSelf(tokenFrom(args, state)), "User loaded"),
  );

  server.registerTool(
    "homebox_update_user_self",
    {
      title: "Update User Self",
      description: "Update the current Homebox user via PUT /api/v1/users/self.",
      inputSchema: { ...authInput, body: jsonObject.describe("User update payload: name, email, etc.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateUserSelf(tokenFrom(args, state), args.body as JsonObject), "User updated"),
  );

  server.registerTool(
    "homebox_delete_user_self",
    {
      title: "Delete User Self",
      description: "DANGEROUS. Delete the current Homebox user account via DELETE /api/v1/users/self. Irreversible.",
      inputSchema: { ...authInput, body: jsonObject.optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteUserSelf(tokenFrom(args, state), args.body as JsonObject | undefined), "User account deleted"),
  );

  server.registerTool(
    "homebox_get_user_settings",
    {
      title: "Get User Settings",
      description: "Get the current Homebox user settings via GET /api/v1/users/self/settings.",
      inputSchema: { ...authInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getUserSettings(tokenFrom(args, state)), "User settings loaded"),
  );

  server.registerTool(
    "homebox_update_user_settings",
    {
      title: "Update User Settings",
      description: "Update the current Homebox user settings via PUT /api/v1/users/self/settings.",
      inputSchema: { ...authInput, body: jsonObject.describe("User settings payload.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.updateUserSettings(tokenFrom(args, state), args.body as JsonObject), "User settings updated"),
  );

  server.registerTool(
    "homebox_change_password",
    {
      title: "Change Password",
      description: "Change the current Homebox user password via PUT /api/v1/users/self/change-password. Payload: currentPassword, newPassword.",
      inputSchema: { ...authInput, body: jsonObject.describe("Password change payload: currentPassword, newPassword.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.changePassword(tokenFrom(args, state), args.body as JsonObject), "Password changed"),
  );

  server.registerTool(
    "homebox_list_api_keys",
    {
      title: "List API Keys",
      description: "List Homebox static API keys for the current user via GET /api/v1/users/self/api-keys. Keys are prefixed with hb_.",
      inputSchema: { ...authInput },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.listApiKeys(tokenFrom(args, state)), "API keys loaded"),
  );

  server.registerTool(
    "homebox_create_api_key",
    {
      title: "Create API Key",
      description: "Create a Homebox static API key via POST /api/v1/users/self/api-keys. Each key takes on the access level of the creating user and is prefixed with hb_. Treat as a secret.",
      inputSchema: { ...authInput, body: jsonObject.optional().describe("API key create payload: name, etc.") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.createApiKey(tokenFrom(args, state), args.body as JsonObject | undefined), "API key created"),
  );

  server.registerTool(
    "homebox_delete_api_key",
    {
      title: "Delete API Key",
      description: "Delete a Homebox static API key by ID via DELETE /api/v1/users/self/api-keys/{id}.",
      inputSchema: { ...authInput, apiKeyId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.deleteApiKey(tokenFrom(args, state), args.apiKeyId), "API key deleted"),
  );
}

function registerBarcodeAssetTools(server: ToolRegistrar, state: ToolState): void {
  const assetIdParam = z.string().min(1).describe("Homebox asset ID (not entity UUID).");

  server.registerTool(
    "homebox_get_asset_by_asset_id",
    {
      title: "Get Entity By Asset ID",
      description: "Get a Homebox entity by its asset ID via GET /api/v1/assets/{id}. Different from entity UUID.",
      inputSchema: { ...collectionInput, assetId: assetIdParam },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.getAssetByAssetId(tokenFrom(args, state), args.assetId), "Asset loaded"),
  );

  server.registerTool(
    "homebox_search_from_barcode",
    {
      title: "Search From Barcode",
      description: "Look up product metadata by barcode/EAN via GET /api/v1/products/search-from-barcode?barcode=<barcode>. Uses configured barcode providers.",
      inputSchema: { ...authInput, barcode: z.string().min(1).describe("EAN/barcode string.") },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => toolResult(() => state.homebox.searchFromBarcode(tokenFrom(args, state), args.barcode), "Barcode lookup completed"),
  );

  server.registerTool(
    "homebox_create_qr_code",
    {
      title: "Create QR Code",
      description: "Generate a QR code image via GET /api/v1/qrcode?data=<data>. Returns a JPEG image (base64) plus structured metadata.",
      inputSchema: { ...authInput, data: z.string().min(1).describe("Data to encode in the QR code, such as an entity URL or asset ID.") },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) => toolResult(() => state.homebox.createQrCode(tokenFrom(args, state), args.data), "QR code generated"),
  );

  server.registerTool(
    "homebox_get_labelmaker_label",
    {
      title: "Get Labelmaker Label",
      description: "Generate a Homebox labelmaker PNG via GET /api/v1/labelmaker/{kind}/{id}. kind=entity or item takes an entity UUID; kind=location takes a location UUID; kind=asset takes a numeric asset ID. Set print=true to send the label to the Homebox server's configured printer instead of returning the PNG; the response is then plain text such as Printed!.",
      inputSchema: {
        ...collectionInput,
        kind: z.enum(["entity", "item", "location", "asset"]).describe("Label target kind."),
        id: z.string().min(1).describe("Entity/location UUID, or numeric asset ID for kind=asset."),
        print: z.boolean().optional().default(false).describe("Physically print on the Homebox server printer instead of returning the PNG."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) => toolResult(() => state.homebox.labelmaker(tokenFrom(args, state), args.kind, args.id, args.print), "Label generated"),
  );
}

function registerGenericRequestTool(server: ToolRegistrar, state: ToolState): void {
  server.registerTool(
    "homebox_api_request",
    {
      title: "Homebox API Request",
      description: "Low-level escape hatch supporting GET, POST, PUT, PATCH and DELETE. It can mutate or delete Homebox data and is marked destructive. Prefer typed tools. Use only when a typed tool does not expose the required endpoint or field. Caller is responsible for full Homebox payload compatibility. Only relative /api/v1/... paths on the configured Homebox instance are allowed; absolute URLs are rejected.",
      inputSchema: {
        ...collectionInput,
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        path: z.string().min(1).describe("Relative path. Must start with /api/v1/. Absolute URLs are rejected."),
        query: z.record(z.string(), queryValue).optional(),
        body: z.unknown().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      toolResult(
        () => state.homebox.apiRequest(args.method, args.path, { token: tokenFrom(args, state), query: args.query, body: args.body }),
        "Homebox API request completed",
      ),
  );
}

function tokenFrom(args: { sessionKey?: string; token?: string }, state: ToolState): string {
  if (state.connectionSession) {
    if (args.token || args.sessionKey) throw new HomeboxMcpError("auth", "Do not pass token or sessionKey when using MCP OAuth; the OAuth connection session is used automatically.");
    return state.connectionSession.current.token;
  }
  if (args.token) return args.token;
  if (args.sessionKey) return state.sessions.get(args.sessionKey).token;
  const defaultToken = defaultSessionToken(state);
  if (defaultToken) return defaultToken;
  throw new HomeboxMcpError("auth", "Provide sessionKey/token or connect to this MCP server with OAuth.");
}

function optionalTokenFrom(args: { sessionKey?: string; token?: string }, state: ToolState): string | undefined {
  if (state.connectionSession) {
    if (args.token || args.sessionKey) throw new HomeboxMcpError("auth", "Do not pass token or sessionKey when using MCP OAuth; the OAuth connection session is used automatically.");
    return state.connectionSession.current.token;
  }
  if (args.token) return args.token;
  if (args.sessionKey) return state.sessions.get(args.sessionKey).token;
  return defaultSessionToken(state);
}

function defaultSessionToken(state: ToolState): string | undefined {
  if (state.connectionSession) return state.connectionSession.current.token;
  if (!state.defaultSessionKey) return undefined;
  return state.sessions.get(state.defaultSessionKey).token;
}

function ensureSessionToolsAllowed(state: ToolState): void {
  if (state.connectionSession) throw new HomeboxMcpError("auth", "Session management tools are disabled for MCP OAuth connections; use the OAuth-authorized Homebox session for tool calls.");
}

export type DownloadResult = { contentType?: string; contentLength: number; base64: string; text?: string; itemId?: string; attachmentId?: string; entityId?: string };

function attachmentUploadPayload(args: { base64?: string; filePath?: string; fileName?: string }): { fileName?: string; base64?: string; filePath?: string } {
  if ((args.base64 === undefined) === (args.filePath === undefined)) {
    throw new HomeboxMcpError("validation", "Provide exactly one of base64 or filePath.");
  }
  if (args.filePath !== undefined) return { filePath: args.filePath, fileName: args.fileName };
  if (!args.fileName) throw new HomeboxMcpError("validation", "fileName is required with base64.");
  return { fileName: args.fileName, base64: args.base64 as string };
}

async function downloadWithOptionalSave<T extends DownloadResult>(
  state: ToolState,
  action: () => Promise<T>,
  options: { saveTo?: string; saveDirectory?: string; fileName?: string },
  saveAction?: () => Promise<object>,
): Promise<Record<string, unknown>> {
  if (!options.saveTo && !options.saveDirectory) return (await action()) as unknown as Record<string, unknown>;
  if (saveAction) return { ...(await saveAction()) };
  const file = await action();
  const metadata: Record<string, unknown> = { ...file };
  delete metadata.base64;
  delete metadata.text;
  const saved = await state.homebox.saveDownload(file, options);
  return { ...metadata, ...saved };
}

function createItemFullMessage(result: CreateItemFullResult): string {
  const warnings = result.warnings?.join(" ");
  if (!result.errors) return warnings ? `Item workflow completed with warnings (${warnings})` : "Item workflow completed";
  const failures = result.errors.map(({ stage, error }) => `${stage}: ${error.message}`).join("; ");
  return `Item ${result.itemId} was created but is incomplete (${failures}). Do not create it again; finish it with homebox_update_item or homebox_ensure_primary_photo`;
}

function bulkMessage(label: string): (result: BulkUpsertResult) => string {
  return ({ created, updated, errors }) => {
    const warned = [...created, ...updated].filter((entry) => Boolean((entry as { warnings?: unknown }).warnings)).length;
    const warningText = warned > 0 ? `. ${warned} item(s) have warnings, for example tags or locations that were not found` : "";
    return errors.length === 0
      ? `${label} completed${warningText}`
      : `${label} finished with errors: ${errors.length} error(s), ${created.length} created, ${updated.length} updated. See errors in the structured result${warningText}`;
  };
}

async function toolResult<T>(action: () => T | Promise<T>, message: string | ((data: T) => string)): Promise<CallToolResult> {
  try {
    const data = await action();
    const content = downloadImageContent(data) ?? savedDownloadContent(data);
    const fallback = content
      ? undefined
      : currentResultMode() === "compatible" && data !== undefined
        ? [{ type: "text" as const, text: compatibleText(data) }]
        : [{ type: "text" as const, text: `${typeof message === "function" ? message(data) : message}.` }];
    return {
      content: content ?? fallback as CallToolResult["content"],
      structuredContent: toStructuredContent(data),
    };
  } catch (error) {
    const safe = toSafeError(error);
    return {
      isError: true,
      content: [{ type: "text", text: `${safe.kind}: ${safe.message}` }],
      structuredContent: safe,
    };
  }
}

function compatibleText(data: unknown): string {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (typeof record.base64 === "string") {
      const { base64, text, ...rest } = record;
      return JSON.stringify({
        ...rest,
        base64Omitted: true,
        base64Length: base64.length,
        ...(typeof text === "string" ? { textOmitted: true, textLength: text.length } : {}),
      });
    }
  }
  return JSON.stringify(data);
}

function savedDownloadContent(data: unknown): CallToolResult["content"] | undefined {
  if (!data || typeof data !== "object") return undefined;
  const saved = data as { savedPath?: unknown; contentLength?: unknown };
  if (typeof saved.savedPath !== "string") return undefined;
  const size = typeof saved.contentLength === "number" ? ` (${saved.contentLength} bytes)` : "";
  return [{ type: "text", text: `Saved to ${saved.savedPath}${size}.` }];
}

function downloadImageContent(data: unknown): CallToolResult["content"] | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as DownloadResult;
  if (typeof d.base64 !== "string" || !d.contentType?.startsWith("image/")) return undefined;
  return [
    { type: "image", data: d.base64, mimeType: d.contentType },
    { type: "text", text: `Attachment downloaded (${d.contentType}, ${d.contentLength} bytes).` },
  ];
}

export function registerHomeboxResources(server: McpServer, state: ToolState): void {
  const attachmentTemplate = new ResourceTemplate("homebox://attachments/{entityId}/{attachmentId}", {
    list: undefined,
    complete: {
      entityId: async (value) => {
        const token = defaultSessionToken(state);
        if (!token) return [];
        try {
          const entities = await state.homebox.listEntities(token, { q: value, pageSize: 10 });
          const items = (entities as { items?: Array<{ id: string; name: string }> }).items ?? [];
          return items.map((e) => e.id);
        } catch { return []; }
      },
      attachmentId: async () => [],
    },
  });

  server.registerResource(
    "homebox-attachment",
    attachmentTemplate,
    { description: "Download a Homebox entity attachment. Returns image content for images, base64 blob for other file types. Reads the user's default collection only. Requires OAuth or connection-authenticated session." },
    async (uri, variables) => {
      const token = defaultSessionToken(state);
      if (!token) throw new HomeboxMcpError("auth", "No authenticated session for resource read. Use homebox_download_attachment or homebox_download_entity_attachment tool instead.");
      const { entityId, attachmentId } = variables as Record<string, string>;
      const file = await state.homebox.downloadEntityAttachment(token, entityId, attachmentId);
      if (file.contentType?.startsWith("image/")) {
        return { contents: [{ uri: uri.href, mimeType: file.contentType, blob: file.base64 }] };
      }
      if (file.text !== undefined) {
        return { contents: [{ uri: uri.href, mimeType: file.contentType ?? "text/plain", text: file.text }] };
      }
      return { contents: [{ uri: uri.href, mimeType: file.contentType ?? "application/octet-stream", blob: file.base64 }] };
    },
  );
}

function toStructuredContent(data: unknown): Record<string, unknown> {
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  if (data === undefined) return { ok: true };
  return { data };
}
