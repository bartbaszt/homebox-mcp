// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { constants as fsConstants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, stat, unlink, type FileHandle } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { HomeboxMcpError } from "./errors.js";
import { HeicConverter } from "./heic-converter.js";
import { currentCollection, requestSignal, throwIfAborted } from "./request-context.js";

export type JsonObject = Record<string, unknown>;
export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

export interface LoginResponse {
  token: string;
  raw?: string;
  expiresAt?: string;
  attachmentToken?: string;
}

export interface RequestOptions {
  token?: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface LocalPhotoFile {
  fileName: string;
  contentType: string;
  contentLength: number;
  base64: string;
}

export interface DownloadedFile {
  contentType?: string;
  contentLength: number;
  base64: string;
  text?: string;
}

export interface SaveDownloadOptions {
  saveTo?: string;
  saveDirectory?: string;
  fileName?: string;
}

export interface SavedDownload {
  savedPath: string;
  relativePath: string;
  fileName: string;
  contentType?: string;
  contentLength: number;
}

export interface PublicUrlFile {
  url: string;
  fileName: string;
  contentType?: string;
  contentLength: number;
  base64: string;
}

export interface UploadEntityAttachmentInput {
  token: string;
  entityId: string;
  fileName?: string;
  base64?: string;
  filePath?: string;
  contentType?: string;
  type?: string;
  primary?: boolean;
  /** Attachment IDs of the item before the upload. Read from Homebox when omitted. */
  knownAttachmentIds?: string[];
}

export interface UploadCsvInput {
  token: string;
  fileName: string;
  base64: string;
  contentType?: string;
}

/** Query of GET /entities. Without isLocation Homebox returns items only. */
export interface EntityFilters {
  q?: string;
  /** Homebox splits the result into pages only when pageSize is given. */
  page?: number;
  pageSize?: number;
  tags?: string[];
  matchAllTags?: boolean;
  negateTags?: boolean;
  parentIds?: string[];
  entityTypeIds?: string[];
  isLocation?: boolean;
  includeArchived?: boolean;
  onlyWithPhoto?: boolean;
  onlyWithoutPhoto?: boolean;
  fields?: string[];
  orderBy?: string;
  orderDirection?: string;
}

export type LocationFilters = Pick<EntityFilters, "q" | "parentIds" | "tags" | "includeArchived" | "page" | "pageSize">;

/** Custom field values by field name. Null removes the field. */
export type CustomFieldValues = Record<string, string | number | boolean | null>;

const API_PREFIX = "/api/v1/";
const NO_ID = "00000000-0000-0000-0000-000000000000";
const SNAPSHOT_DIRECTORY_PREFIX = "homebox-mcp-snapshot-";
const BLOCKED_IPV6 = createBlockedIpv6List();
const GLOBAL_IPV6 = createGlobalIpv6List();

class StreamedMultipartBody {
  constructor(
    readonly stream: ReadableStream<Uint8Array>,
    readonly contentType: string,
    readonly contentLength: number,
  ) {}
}

export class HomeboxClient {
  private readonly heic: HeicConverter;
  private readonly instanceName = `instance-${process.pid}-${randomUUID()}`;
  private readonly snapshots = new Set<string>();

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly maxUploadBytes: number,
    private readonly maxDownloadBytes: number,
    private readonly localFileRoot?: string,
    private readonly readOnly = false,
    private readonly allowLocalWrites = true,
    private readonly maxImagePixels = 40_000_000,
    heicConcurrency = 1,
    heicTimeoutMs = 30_000,
    private readonly allowExternalUrls = true,
    private readonly allowDestructive = true,
  ) {
    this.heic = new HeicConverter(heicConcurrency, heicTimeoutMs);
  }

  async status(): Promise<unknown> {
    return this.request("GET", "/api/v1/status");
  }

  async login(username: string, password: string, stayLoggedIn = true): Promise<LoginResponse> {
    const response = await this.request<LoginResponse>("POST", "/api/v1/users/login", {
      body: { username, password, stayLoggedIn },
    });
    return normalizeTokenResponse(response, "login");
  }

  async refresh(token: string): Promise<LoginResponse> {
    const response = await this.request<LoginResponse>("GET", "/api/v1/users/refresh", { token });
    return normalizeTokenResponse(response, "refresh");
  }

  async logout(token: string): Promise<unknown> {
    return this.request("POST", "/api/v1/users/logout", { token });
  }

  async logoutAll(token: string): Promise<unknown> {
    return this.request("POST", "/api/v1/users/logout/all", { token });
  }

  async registerUser(body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/users/register", { body });
  }

  async forgotPassword(body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/users/forgot-password", { body });
  }

  async resetPassword(body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/users/reset-password", { body });
  }

  async labelmaker(token: string, kind: "entity" | "item" | "location" | "asset", id: string, print = false): Promise<DownloadedFile> {
    return this.downloadFile(`/api/v1/labelmaker/${kind}/${encodeURIComponent(id)}`, token, print ? { print: true } : undefined);
  }

  /** Marks the default collection of the user, which Homebox uses when a call names no collection. */
  async listCollections(token: string): Promise<unknown> {
    const [collections, user] = await Promise.all([this.request("GET", "/api/v1/groups/all", { token }), this.getUserSelf(token)]);
    const defaultId = objectRecord(objectRecord(user)?.item)?.defaultGroupId;
    return (Array.isArray(collections) ? collections : []).map((collection) => ({ ...objectRecord(collection), isDefault: objectRecord(collection)?.id === defaultId }));
  }

  async getGroup(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/groups", { token });
  }

  async updateGroup(token: string, changes: JsonObject): Promise<unknown> {
    const current = objectRecord(await this.getGroup(token)) ?? {};
    return this.request("PUT", "/api/v1/groups", { token, body: withCurrent(current, ["name", "currency"], changes) });
  }

  async createGroup(token: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/groups", { token, body });
  }

  async deleteGroup(token: string): Promise<unknown> {
    return this.request("DELETE", "/api/v1/groups", { token });
  }

  async listGroupInvitations(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/groups/invitations", { token });
  }

  async createGroupInvitation(token: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/groups/invitations", { token, body });
  }

  async acceptGroupInvitation(token: string, invitationToken: string): Promise<unknown> {
    return this.request("POST", `/api/v1/groups/invitations/${encodeURIComponent(invitationToken)}`, { token, body: {} });
  }

  async deleteGroupInvitation(token: string, invitationId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/groups/invitations/${encodeURIComponent(invitationId)}`, { token });
  }

  async listGroupMembers(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/groups/members", { token });
  }

  async removeGroupMember(token: string, userId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/groups/members/${encodeURIComponent(userId)}`, { token });
  }

  async totalStatistics(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/groups/statistics", { token });
  }

  /** Homebox answers null instead of an empty list. */
  async locationStatistics(token: string): Promise<unknown> {
    return (await this.request("GET", "/api/v1/groups/statistics/locations", { token })) ?? [];
  }

  /** Dates are YYYY-MM-DD. Without them Homebox reports the last month only. */
  async purchasePriceStatistics(token: string, start?: string, end?: string): Promise<unknown> {
    return this.request("GET", "/api/v1/groups/statistics/purchase-price", { token, query: { start, end } });
  }

  /** Homebox answers null instead of an empty list. */
  async tagStatistics(token: string): Promise<unknown> {
    return (await this.request("GET", "/api/v1/groups/statistics/tags", { token })) ?? [];
  }

  async listGroupExports(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/group/exports", { token });
  }

  async startGroupExport(token: string): Promise<unknown> {
    return this.request("POST", "/api/v1/group/exports", { token, body: {} });
  }

  async deleteGroupExport(token: string, exportId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/group/exports/${encodeURIComponent(exportId)}`, { token });
  }

  async downloadGroupExportArtifact(token: string, exportId: string): Promise<DownloadedFile & { exportId: string }> {
    const file = await this.downloadFile(`/api/v1/group/exports/${encodeURIComponent(exportId)}/download`, token);
    return { exportId, ...file };
  }

  async importGroupZip(input: UploadCsvInput): Promise<unknown> {
    return this.request("POST", "/api/v1/group/import", {
      token: input.token,
      body: this.multipartFile("file", input.fileName, input.base64, input.contentType),
    });
  }

  async billOfMaterials(token: string): Promise<DownloadedFile> {
    return this.downloadFile("/api/v1/reporting/bill-of-materials", token);
  }

  async createMissingThumbnails(token: string): Promise<unknown> {
    return this.request("POST", "/api/v1/actions/create-missing-thumbnails", { token });
  }

  async ensureAssetIds(token: string): Promise<unknown> {
    return this.request("POST", "/api/v1/actions/ensure-asset-ids", { token });
  }

  async ensureImportRefs(token: string): Promise<unknown> {
    return this.request("POST", "/api/v1/actions/ensure-import-refs", { token });
  }

  async wipeInventory(token: string, options: { wipeTags?: boolean; wipeLocations?: boolean; wipeMaintenance?: boolean }): Promise<unknown> {
    return this.request("POST", "/api/v1/actions/wipe-inventory", { token, body: options });
  }

  async zeroItemTimeFields(token: string): Promise<unknown> {
    return this.request("POST", "/api/v1/actions/zero-item-time-fields", { token });
  }

  async getAssetByAssetId(token: string, assetId: string): Promise<unknown> {
    return this.request("GET", `/api/v1/assets/${encodeURIComponent(assetId)}`, { token });
  }

  async searchFromBarcode(token: string, barcode: string): Promise<unknown> {
    return this.request("GET", "/api/v1/products/search-from-barcode", { token, query: { productEAN: barcode } });
  }

  async createQrCode(token: string, data: string): Promise<DownloadedFile> {
    return this.downloadFile("/api/v1/qrcode", token, { data });
  }

  async listApiKeys(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/users/self/api-keys", { token });
  }

  async createApiKey(token: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/users/self/api-keys", { token, body });
  }

  async deleteApiKey(token: string, apiKeyId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/users/self/api-keys/${encodeURIComponent(apiKeyId)}`, { token });
  }

  async getUserSelf(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/users/self", { token });
  }

  async getUserId(token: string): Promise<string> {
    const user = (await this.getUserSelf(token)) as { item?: { id?: unknown } } | undefined;
    const id = user?.item?.id;
    if (typeof id !== "string" || !id) throw new HomeboxMcpError("homebox", "Homebox did not return the user of this token.");
    return id;
  }

  async updateUserSelf(token: string, changes: JsonObject): Promise<unknown> {
    return this.request("PUT", "/api/v1/users/self", { token, body: withCurrent(itemOf(await this.getUserSelf(token)), ["name", "email"], changes) });
  }

  async deleteUserSelf(token: string): Promise<unknown> {
    return this.request("DELETE", "/api/v1/users/self", { token });
  }

  async getUserSettings(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/users/self/settings", { token });
  }

  async updateUserSettings(token: string, changes: JsonObject): Promise<unknown> {
    const current = itemOf(await this.getUserSettings(token));
    return this.request("PUT", "/api/v1/users/self/settings", { token, body: { ...current, ...changes } });
  }

  async changePassword(token: string, currentPassword: string, newPassword: string): Promise<unknown> {
    return this.request("PUT", "/api/v1/users/self/change-password", { token, body: { current: currentPassword, new: newPassword } });
  }

  async listCurrencies(token?: string): Promise<unknown> {
    return this.request("GET", "/api/v1/currencies", token ? { token } : {});
  }

  async listEntities(token: string, filters: EntityFilters): Promise<unknown> {
    return this.request("GET", "/api/v1/entities", { token, query: { ...filters } });
  }

  async createEntity(token: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/entities", { token, body });
  }

  async createItem(token: string, body: JsonObject): Promise<unknown> {
    return this.createEntity(token, normalizeEntityPayload(body));
  }

  async exportEntities(token: string): Promise<DownloadedFile> {
    return this.downloadFile("/api/v1/entities/export", token);
  }

  async importEntities(input: UploadCsvInput): Promise<unknown> {
    return this.request("POST", "/api/v1/entities/import", {
      token: input.token,
      body: this.multipartFile("csv", input.fileName, input.base64, input.contentType),
    });
  }

  async listEntityFieldNames(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/entities/fields", { token });
  }

  async listEntityFieldValues(token: string, field: string): Promise<unknown> {
    return this.request("GET", "/api/v1/entities/fields/values", { token, query: { field } });
  }

  async listEntitiesTree(token: string, withItems?: boolean): Promise<unknown> {
    return this.request("GET", "/api/v1/entities/tree", { token, query: { withItems } });
  }

  async getEntity(token: string, entityId: string): Promise<JsonObject> {
    return this.request<JsonObject>("GET", `/api/v1/entities/${encodeURIComponent(entityId)}`, { token });
  }

  async putEntity(token: string, entityId: string, body: JsonObject): Promise<unknown> {
    return this.request("PUT", `/api/v1/entities/${encodeURIComponent(entityId)}`, { token, body: normalizeEntityPayload(body) });
  }

  async deleteEntity(token: string, entityId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/entities/${encodeURIComponent(entityId)}`, { token });
  }

  async duplicateEntity(token: string, entityId: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", `/api/v1/entities/${encodeURIComponent(entityId)}/duplicate`, { token, body });
  }

  async getEntityPath(token: string, entityId: string): Promise<unknown> {
    return this.request("GET", `/api/v1/entities/${encodeURIComponent(entityId)}/path`, { token });
  }

  async listEntityAttachments(token: string, entityId: string): Promise<unknown> {
    const entity = await this.getEntity(token, entityId);
    return entity.attachments ?? [];
  }

  async uploadEntityAttachment(input: UploadEntityAttachmentInput): Promise<unknown> {
    if ((input.base64 === undefined) === (input.filePath === undefined)) {
      throw new HomeboxMcpError("validation", "Provide exactly one of base64 or filePath.");
    }
    if (!input.filePath && !input.fileName) throw new HomeboxMcpError("validation", "fileName is required with base64.");
    const title = safeFileName(input.fileName ?? basename(input.filePath as string), "attachment");
    const fields = { name: title, type: input.type, primary: input.primary };
    const knownIds = new Set<unknown>(input.knownAttachmentIds ?? attachmentsOf(await this.getEntity(input.token, input.entityId)).map(({ id }) => id));
    const form = input.filePath !== undefined
      ? await this.multipartFileStream("file", input.filePath, title, input.contentType, fields)
      : this.multipartFile("file", input.fileName as string, input.base64 as string, input.contentType, fields);
    const response = await this.request("POST", `/api/v1/entities/${encodeURIComponent(input.entityId)}/attachments`, { token: input.token, body: form });
    assertAttachmentStored(response, knownIds, title);
    return response;
  }

  async createExternalEntityAttachment(token: string, entityId: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", `/api/v1/entities/${encodeURIComponent(entityId)}/attachments/external`, { token, body });
  }

  async downloadEntityAttachment(token: string, itemId: string, attachmentId: string): Promise<DownloadedFile & { itemId: string; attachmentId: string }> {
    const file = await this.downloadFile(
      `/api/v1/entities/${encodeURIComponent(itemId)}/attachments/${encodeURIComponent(attachmentId)}`,
      token,
      undefined,
      () => this.assertRedirectAllowed(token, itemId, attachmentId),
    );
    return { itemId, attachmentId, ...file };
  }

  /** Homebox chooses the address behind a stored file, but the address of an external link was chosen by a caller. */
  private async assertRedirectAllowed(token: string, entityId: string, attachmentId: string): Promise<void> {
    if (this.allowExternalUrls) return;
    const { mimeType } = await this.ownAttachment(token, entityId, attachmentId);
    if (typeof mimeType === "string" && !mimeType.startsWith("link/")) return;
    throw new HomeboxMcpError("validation", "HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false blocks this download, because the attachment is a link to an external address.");
  }

  /** Homebox replaces title, type and primary together, so fields missing in the body keep their current value. */
  async updateEntityAttachment(token: string, entityId: string, attachmentId: string, body: JsonObject): Promise<unknown> {
    const current = await this.ownAttachment(token, entityId, attachmentId);
    return this.request("PUT", `/api/v1/entities/${encodeURIComponent(entityId)}/attachments/${encodeURIComponent(attachmentId)}`, { token, body: withCurrent(current, ["title", "type", "primary"], body) });
  }

  async deleteEntityAttachment(token: string, entityId: string, attachmentId: string): Promise<unknown> {
    await this.ownAttachment(token, entityId, attachmentId);
    return this.request("DELETE", `/api/v1/entities/${encodeURIComponent(entityId)}/attachments/${encodeURIComponent(attachmentId)}`, { token });
  }

  /** Homebox checks only the collection of an attachment, so a wrong entity ID would change a file of another entity. */
  private async ownAttachment(token: string, entityId: string, attachmentId: string): Promise<JsonObject> {
    const attachment = attachmentsOf(await this.getEntity(token, entityId)).find(({ id }) => id === attachmentId);
    if (!attachment) throw new HomeboxMcpError("not_found", `Item ${entityId} has no attachment ${attachmentId}. Nothing was changed.`);
    return attachment;
  }

  async listEntityMaintenance(token: string, entityId: string, status?: "scheduled" | "completed" | "both"): Promise<unknown> {
    return this.request("GET", `/api/v1/entities/${encodeURIComponent(entityId)}/maintenance`, { token, query: { status } });
  }

  async createEntityMaintenance(token: string, entityId: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", `/api/v1/entities/${encodeURIComponent(entityId)}/maintenance`, { token, body: maintenancePayload(body) });
  }

  async listEntityTypes(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/entity-types", { token });
  }

  async createEntityType(token: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/entity-types", { token, body });
  }

  async updateEntityType(token: string, entityTypeId: string, changes: JsonObject): Promise<unknown> {
    const current = findRecord(await this.listEntityTypes(token), entityTypeId, "Entity type");
    const body = withCurrent(current, ["name", "isLocation", "icon", "defaultTemplateId"], changes);
    return this.request("PUT", `/api/v1/entity-types/${encodeURIComponent(entityTypeId)}`, { token, body });
  }

  async deleteEntityType(token: string, entityTypeId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/entity-types/${encodeURIComponent(entityTypeId)}`, { token });
  }

  async listEntityTemplates(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/templates", { token });
  }

  async createEntityTemplate(token: string, body: JsonObject & { customFields?: CustomFieldValues }): Promise<unknown> {
    return this.request("POST", "/api/v1/templates", { token, body: templatePayload(body) });
  }

  async getEntityTemplate(token: string, templateId: string): Promise<unknown> {
    return this.request("GET", `/api/v1/templates/${encodeURIComponent(templateId)}`, { token });
  }

  async updateEntityTemplate(token: string, templateId: string, changes: JsonObject & { customFields?: CustomFieldValues }): Promise<unknown> {
    const current = objectRecord(await this.getEntityTemplate(token, templateId)) ?? {};
    // Homebox returns the default location and tags as objects, but reads their IDs.
    const defaults = {
      ...current,
      defaultLocationId: objectRecord(current.defaultLocation)?.id ?? null,
      defaultTagIds: (Array.isArray(current.defaultTags) ? current.defaultTags : []).map((tag) => objectRecord(tag)?.id),
    };
    return this.request("PUT", `/api/v1/templates/${encodeURIComponent(templateId)}`, { token, body: withCurrent(defaults, TEMPLATE_FIELDS, templatePayload(changes, current.fields)) });
  }

  async deleteEntityTemplate(token: string, templateId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/templates/${encodeURIComponent(templateId)}`, { token });
  }

  async createEntityFromTemplate(token: string, templateId: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", `/api/v1/templates/${encodeURIComponent(templateId)}/create-item`, { token, body });
  }

  async listMaintenance(token: string, status?: "scheduled" | "completed" | "both"): Promise<unknown> {
    return this.request("GET", "/api/v1/maintenance", { token, query: { status: status ?? "both" } });
  }

  async updateMaintenanceEntry(token: string, maintenanceId: string, changes: JsonObject): Promise<unknown> {
    const current = findRecord(await this.listMaintenance(token), maintenanceId, "Maintenance entry");
    const body = maintenancePayload(withCurrent(current, ["name", "description", "scheduledDate", "completedDate", "cost"], changes));
    return this.request("PUT", `/api/v1/maintenance/${encodeURIComponent(maintenanceId)}`, { token, body });
  }

  async deleteMaintenanceEntry(token: string, maintenanceId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/maintenance/${encodeURIComponent(maintenanceId)}`, { token });
  }

  async listNotifiers(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/notifiers", { token });
  }

  async createNotifier(token: string, body: JsonObject): Promise<unknown> {
    return this.request("POST", "/api/v1/notifiers", { token, body });
  }

  async testNotifier(token: string, url: string): Promise<unknown> {
    return this.request("POST", "/api/v1/notifiers/test", { token, query: { url } });
  }

  /** Homebox keeps the URL when it is missing. */
  async updateNotifier(token: string, notifierId: string, changes: JsonObject): Promise<unknown> {
    const current = findRecord(await this.listNotifiers(token), notifierId, "Notifier");
    return this.request("PUT", `/api/v1/notifiers/${encodeURIComponent(notifierId)}`, { token, body: withCurrent(current, ["name", "isActive"], changes) });
  }

  async deleteNotifier(token: string, notifierId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/notifiers/${encodeURIComponent(notifierId)}`, { token });
  }

  /** Reads every page unless pageSize asks for a single one. */
  async listLocations(token: string, filters: LocationFilters = {}): Promise<unknown> {
    if (filters.pageSize !== undefined) return this.listEntities(token, { isLocation: true, ...filters });
    const pageSize = 500;
    let page = 1;
    const first = await this.listEntities(token, { isLocation: true, ...filters, page, pageSize });
    if (Array.isArray(first)) return first;
    const firstRecord = objectRecord(first);
    if (!firstRecord || !Array.isArray(firstRecord.items)) return first;

    const items = [...firstRecord.items];
    const total = typeof firstRecord.total === "number" ? firstRecord.total : undefined;
    let lastPageSize = firstRecord.items.length;
    while ((total !== undefined ? items.length < total : lastPageSize === pageSize) && page < 10_000) {
      page += 1;
      const next = objectRecord(await this.listEntities(token, { isLocation: true, ...filters, page, pageSize }));
      const nextItems = Array.isArray(next?.items) ? next.items : [];
      items.push(...nextItems);
      lastPageSize = nextItems.length;
      if (lastPageSize === 0) break;
    }
    return { ...firstRecord, page: 1, pageSize, total: total ?? items.length, items };
  }

  async createLocation(token: string, body: JsonObject): Promise<unknown> {
    // Homebox ignores isLocation on create; only a location entity type makes the new entity a location.
    const entity: JsonObject = { ...body };
    delete entity.isLocation;
    if (entity.entityTypeId === undefined) entity.entityTypeId = await this.defaultLocationTypeId(token);
    return this.createEntity(token, entity);
  }

  private async defaultLocationTypeId(token: string): Promise<string> {
    const types = await this.listEntityTypes(token);
    const locationTypes = (Array.isArray(types) ? types : [])
      .map(objectRecord)
      .filter((type) => type?.isLocation === true && typeof type.id === "string")
      .sort((a, b) => String(a?.createdAt ?? "").localeCompare(String(b?.createdAt ?? "")));
    const id = locationTypes[0]?.id;
    if (typeof id !== "string") {
      throw new HomeboxMcpError("homebox", "This Homebox collection has no location entity type. Create a location type in Homebox, then retry.");
    }
    return id;
  }

  async listTags(token: string): Promise<unknown> {
    return this.request("GET", "/api/v1/tags", { token });
  }

  async createTag(token: string, name: string): Promise<unknown> {
    return this.request("POST", "/api/v1/tags", { token, body: { name } });
  }

  async getTag(token: string, tagId: string): Promise<unknown> {
    return this.request("GET", `/api/v1/tags/${encodeURIComponent(tagId)}`, { token });
  }

  async updateTag(token: string, tagId: string, changes: JsonObject): Promise<unknown> {
    const current = objectRecord(await this.getTag(token, tagId)) ?? {};
    // A tag without a parent has the zero ID, which is not a tag that can be written back.
    if (current.parentId === NO_ID) delete current.parentId;
    const body = withCurrent(current, ["name", "description", "color", "icon", "parentId"], changes);
    return this.request("PUT", `/api/v1/tags/${encodeURIComponent(tagId)}`, { token, body });
  }

  async deleteTag(token: string, tagId: string): Promise<unknown> {
    return this.request("DELETE", `/api/v1/tags/${encodeURIComponent(tagId)}`, { token });
  }

  async updateItem(token: string, itemId: string, changes: JsonObject & { customFields?: CustomFieldValues }): Promise<unknown> {
    const { customFields, ...patch } = changes;
    const body = mergeEntityForPut(await this.getEntity(token, itemId), patch);
    if (customFields) body.fields = applyCustomFields(Array.isArray(body.fields) ? body.fields : [], customFields);
    return this.putEntity(token, itemId, body);
  }

  async fetchPublicUrlFile(url: string, fileName?: string, contentType?: string): Promise<PublicUrlFile> {
    if (!this.allowExternalUrls) {
      throw new HomeboxMcpError("validation", "Photo URLs are disabled (HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false). Use filePath or base64 instead.");
    }
    const fetched = await fetchPublicUrlLimited(url, this.timeoutMs, this.maxUploadBytes, "Public URL content exceeds HOMEBOX_MCP_MAX_UPLOAD_BYTES");
    const responseContentType = mediaType(headerValue(fetched.headers["content-type"]));
    if (responseContentType === "text/html" || responseContentType === "application/xhtml+xml") {
      throw new HomeboxMcpError("validation", `photoUrl is not a direct image URL; got ${responseContentType}. The URL must point to an image file (image/jpeg, image/png, image/webp), not a product page. Store product page URLs in sourceUrls/notes instead.`);
    }
    const detectedType = detectImageContentType(fetched.buffer);
    if (!detectedType) throw new HomeboxMcpError("validation", "photoUrl did not return a recognized image file");
    if (responseContentType?.startsWith("image/")) assertMatchingImageContentType(responseContentType, detectedType);
    const photo = await this.normalizePhoto(fetched.buffer, contentType, "photoUrl did not return a recognized image file");
    const name = fileName ?? fileNameFromUrl(fetched.url) ?? "photo";
    return {
      url: fetched.url.toString(),
      fileName: safeFileName(photo.converted ? jpegFileName(name) : name),
      contentType: photo.contentType,
      contentLength: photo.buffer.byteLength,
      base64: photo.buffer.toString("base64"),
    };
  }

  async readLocalPhotoFile(filePath: string, fileName?: string, contentType?: string): Promise<LocalPhotoFile> {
    const { resolvedPath, buffer } = await this.readLocalFile(filePath);
    const photo = await this.normalizePhoto(buffer, contentType, "filePath must contain a recognized image file");
    const name = fileName ?? basename(resolvedPath);
    return {
      fileName: safeFileName(photo.converted ? jpegFileName(name) : name),
      contentType: photo.contentType,
      contentLength: photo.buffer.byteLength,
      base64: photo.buffer.toString("base64"),
    };
  }

  async inspectLocalPhotoFile(filePath: string, fileName?: string, contentType?: string): Promise<{ fileName: string; contentType: string; contentLength: number }> {
    const { resolvedPath, handle, size } = await this.openLocalFile(filePath);
    try {
      const prefix = Buffer.alloc(Math.min(12, size));
      if (prefix.byteLength > 0) await handle.read(prefix, 0, prefix.byteLength, 0);
      const detectedType = detectImageContentType(prefix);
      if (!detectedType) throw new HomeboxMcpError("validation", "filePath must contain a recognized image file");
      assertMatchingImageContentType(contentType, detectedType);
      return { fileName: safeFileName(fileName ?? basename(resolvedPath)), contentType: detectedType, contentLength: size };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async createLocalFileSnapshot(filePath: string): Promise<{ filePath: string; fileName: string; contentLength: number; cleanup: () => Promise<void> }> {
    const { resolvedPath, handle: source, size } = await this.openLocalFile(filePath);
    const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
    let snapshotPath: string | undefined;
    let target: FileHandle | undefined;
    try {
      // Snapshots stay outside the local file root, so photo uploads work with a read-only mount.
      const createdPath = join(await createSnapshotDirectory(), `snapshot-${randomUUID()}`);
      snapshotPath = createdPath;
      this.snapshots.add(createdPath);
      const before = await source.stat({ bigint: true });
      if (before.size !== BigInt(size)) throw new HomeboxMcpError("validation", "Local file changed while it was being snapshotted");
      target = await open(createdPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
      let position = 0;
      while (position < size) {
        throwIfAborted();
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - position));
        const { bytesRead } = await source.read(chunk, 0, chunk.byteLength, position);
        if (bytesRead === 0) throw new HomeboxMcpError("validation", "Local file changed while it was being snapshotted");
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await target.write(chunk, offset, bytesRead - offset);
          if (bytesWritten <= 0) throw new HomeboxMcpError("validation", "Could not write the local file snapshot");
          offset += bytesWritten;
        }
        position += bytesRead;
      }
      const after = await source.stat({ bigint: true });
      if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
        throw new HomeboxMcpError("validation", "Local file changed while it was being snapshotted");
      }
      await target.close();
      target = undefined;

      return {
        filePath: createdPath,
        fileName: basename(resolvedPath),
        contentLength: size,
        cleanup: () => this.removeSnapshot(createdPath),
      };
    } catch (error) {
      await target?.close().catch(() => undefined);
      if (snapshotPath) await this.removeSnapshot(snapshotPath);
      throw error;
    } finally {
      await source.close().catch(() => undefined);
    }
  }

  private async removeSnapshot(snapshotPath: string): Promise<void> {
    if (!this.snapshots.delete(snapshotPath)) return;
    await rm(dirname(snapshotPath), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }

  async cleanupStaleTemporaryFiles(maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
    if (!this.localFileRoot) return 0;
    const cutoff = Date.now() - maxAgeMs;
    const downloads = await removeStaleDirectories(dirname(this.downloadTempDir()), "instance-", cutoff);
    // The system temporary directory can be shared, so only directories of this user are removed.
    const snapshots = await removeStaleDirectories(tmpdir(), SNAPSHOT_DIRECTORY_PREFIX, cutoff, process.getuid?.());
    return downloads + snapshots;
  }

  async close(): Promise<void> {
    await Promise.all([...this.snapshots].map((snapshotPath) => this.removeSnapshot(snapshotPath)));
    if (this.localFileRoot) await rm(this.downloadTempDir(), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Saved downloads are published with a hard link, so their temporary files must stay under the root. */
  private downloadTempDir(): string {
    return join(resolve(this.localFileRoot as string), ".homebox-mcp-tmp", this.instanceName);
  }

  async hashLocalFile(filePath: string): Promise<string> {
    const { handle, size } = await this.openLocalFile(filePath);
    const hash = createHash("sha256");
    let position = 0;
    let remaining = size;
    try {
      while (remaining > 0) {
        throwIfAborted();
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
        const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, position);
        if (bytesRead === 0) throw new HomeboxMcpError("validation", "Local file changed while it was being hashed");
        hash.update(chunk.subarray(0, bytesRead));
        position += bytesRead;
        remaining -= bytesRead;
      }
      const info = await handle.stat();
      if (info.size !== size) throw new HomeboxMcpError("validation", "Local file changed while it was being hashed");
      return hash.digest("hex");
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** The content is not returned, so a photo that was small enough to upload can always be compared. */
  async hashEntityAttachment(token: string, entityId: string, attachmentId: string): Promise<string> {
    const maxBytes = Math.max(this.maxDownloadBytes, this.maxUploadBytes);
    const tooLarge = `Attachment is too large to compare (limit ${maxBytes} bytes)`;
    const path = `/api/v1/entities/${encodeURIComponent(entityId)}/attachments/${encodeURIComponent(attachmentId)}`;
    return this.rawRequest("GET", path, { token }, true, async (response) => {
      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        if (!location) throw new HomeboxMcpError("validation", "Download redirect did not include Location header");
        await this.assertRedirectAllowed(token, entityId, attachmentId);
        const target = new URL(location, response.url || this.url(path));
        const fetched = await fetchPublicUrlLimited(target.toString(), this.timeoutMs, maxBytes, tooLarge);
        return createHash("sha256").update(fetched.buffer).digest("hex");
      }
      if (!response.body) return createHash("sha256").digest("hex");
      const reader = response.body.getReader();
      const hash = createHash("sha256");
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new HomeboxMcpError("validation", tooLarge);
          }
          hash.update(value);
        }
      } finally {
        reader.releaseLock();
      }
      return hash.digest("hex");
    });
  }

  private async openLocalFile(filePath: string): Promise<{ resolvedPath: string; handle: FileHandle; size: number }> {
    if (!this.localFileRoot) {
      throw new HomeboxMcpError("validation", "filePath is disabled. Configure HOMEBOX_MCP_LOCAL_FILE_ROOT to enable local file access.");
    }
    const root = this.snapshots.has(filePath) ? dirname(filePath) : resolve(this.localFileRoot);
    const requestedPath = isAbsolute(filePath) ? filePath : resolve(root, filePath);
    const resolvedPath = await realpath(requestedPath);
    if (!pathIsWithin(root, resolvedPath)) {
      throw new HomeboxMcpError("validation", "filePath must resolve beneath HOMEBOX_MCP_LOCAL_FILE_ROOT");
    }

    const expected = await stat(resolvedPath);
    const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
    const handle = await open(resolvedPath, fsConstants.O_RDONLY | noFollow);
    try {
      const openedPath = await realpath(requestedPath);
      if (openedPath !== resolvedPath || !pathIsWithin(root, openedPath)) {
        throw new HomeboxMcpError("validation", "filePath changed while it was being opened");
      }
      const info = await handle.stat();
      if (info.dev !== expected.dev || info.ino !== expected.ino) {
        throw new HomeboxMcpError("validation", "filePath changed while it was being opened");
      }
      if (!info.isFile()) throw new HomeboxMcpError("validation", "filePath must reference a regular file");
      if (info.size > this.maxUploadBytes) {
        throw new HomeboxMcpError("validation", `Local file exceeds HOMEBOX_MCP_MAX_UPLOAD_BYTES (${this.maxUploadBytes})`);
      }
      return { resolvedPath, handle, size: info.size };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  private async readLocalFile(filePath: string): Promise<{ resolvedPath: string; buffer: Buffer }> {
    const { resolvedPath, handle } = await this.openLocalFile(filePath);
    try {
      const buffer = await readFileHandleLimited(handle, this.maxUploadBytes);
      return { resolvedPath, buffer };
    } finally {
      await handle.close();
    }
  }

  async validateBase64Photo(base64: string, fileName: string, contentType?: string): Promise<LocalPhotoFile> {
    const compact = base64.replace(/\s/g, "");
    const maxEncodedLength = Math.ceil(this.maxUploadBytes / 3) * 4;
    if (compact.length > maxEncodedLength || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
      throw new HomeboxMcpError("validation", "base64 must be valid image data within HOMEBOX_MCP_MAX_UPLOAD_BYTES");
    }
    const buffer = Buffer.from(compact, "base64");
    if (buffer.byteLength > this.maxUploadBytes) {
      throw new HomeboxMcpError("validation", `Upload exceeds HOMEBOX_MCP_MAX_UPLOAD_BYTES (${this.maxUploadBytes})`);
    }
    const photo = await this.normalizePhoto(buffer, contentType, "base64 must contain a recognized JPEG, PNG, WebP or HEIC image");
    return {
      fileName: safeFileName(photo.converted ? jpegFileName(fileName) : fileName),
      contentType: photo.contentType,
      contentLength: photo.buffer.byteLength,
      base64: photo.buffer.toString("base64"),
    };
  }

  private async normalizePhoto(buffer: Buffer, providedContentType: string | undefined, invalidMessage: string): Promise<{ buffer: Buffer; contentType: string; converted: boolean }> {
    const detectedType = detectImageContentType(buffer);
    if (!detectedType) throw new HomeboxMcpError("validation", invalidMessage);
    assertMatchingImageContentType(providedContentType, detectedType);
    if (detectedType !== "image/heic") return { buffer, contentType: detectedType, converted: false };
    const pixels = heifPixelCount(buffer);
    if (pixels === undefined) throw new HomeboxMcpError("validation", "HEIC image dimensions could not be read");
    if (pixels > this.maxImagePixels) {
      throw new HomeboxMcpError("validation", `HEIC image exceeds HOMEBOX_MCP_MAX_IMAGE_PIXELS (${this.maxImagePixels})`);
    }
    try {
      const converted = await this.heic.convert(buffer, requestSignal());
      if (converted.byteLength > this.maxUploadBytes) {
        throw new HomeboxMcpError("validation", `Converted HEIC image exceeds HOMEBOX_MCP_MAX_UPLOAD_BYTES (${this.maxUploadBytes})`);
      }
      return { buffer: converted, contentType: "image/jpeg", converted: true };
    } catch (error) {
      if (error instanceof HomeboxMcpError) throw error;
      throw new HomeboxMcpError("validation", `HEIC image could not be converted to JPEG: ${(error as Error).message}`);
    }
  }

  async downloadEntityAttachmentToFile(token: string, itemId: string, attachmentId: string, options: SaveDownloadOptions): Promise<SavedDownload & { itemId: string; attachmentId: string }> {
    const path = `/api/v1/entities/${encodeURIComponent(itemId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const saved = await this.downloadFileToPath(path, token, options, () => this.assertRedirectAllowed(token, itemId, attachmentId));
    return { itemId, attachmentId, ...saved };
  }

  private async downloadFileToPath(path: string, token: string, options: SaveDownloadOptions, beforeRedirect: () => Promise<void>): Promise<SavedDownload> {
    return this.rawRequest("GET", path, { token }, true, async (response) => {
      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        if (!location) throw new HomeboxMcpError("validation", "Download redirect did not include Location header");
        await beforeRedirect();
        const target = new URL(location, response.url || this.url(path));
        return this.fetchPublicUrlToFile(target.toString(), options);
      }

      const contentType = response.headers.get("content-type") ?? undefined;
      const contentLengthHeader = response.headers.get("content-length");
      const advertisedLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : undefined;
      if (advertisedLength && advertisedLength > this.maxDownloadBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new HomeboxMcpError("validation", `Download exceeds HOMEBOX_MCP_MAX_DOWNLOAD_BYTES (${this.maxDownloadBytes})`);
      }

      try {
        const target = await this.prepareSaveTarget(options, contentType);
        const { savedPath, contentLength } = await this.writeChunksToTarget(target, responseChunks(response), this.maxDownloadBytes);
        return this.savedDownloadResult(savedPath, contentType, contentLength);
      } catch (error) {
        await response.body?.cancel().catch(() => undefined);
        throw error;
      }
    });
  }

  private async fetchPublicUrlToFile(rawUrl: string, options: SaveDownloadOptions): Promise<SavedDownload> {
    let current = publicHttpUrl(rawUrl);
    const externalSignal = requestSignal();
    const { signal, clear } = timeoutSignal(this.timeoutMs, externalSignal);
    try {
      for (let redirects = 0; redirects <= 5; redirects += 1) {
        const response = await requestPublicUrl(current, signal);
        if (isRedirectStatus(response.statusCode ?? 0)) {
          response.destroy();
          const location = headerValue(response.headers.location);
          if (!location) throw new HomeboxMcpError("validation", "Public URL redirect did not include Location header");
          current = publicHttpUrl(new URL(location, current).toString());
          continue;
        }
        if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
          response.destroy();
          throw new HomeboxMcpError("network", `Public URL fetch failed (${response.statusCode})`);
        }

        const contentType = headerValue(response.headers["content-type"]);
        const contentLengthHeader = headerValue(response.headers["content-length"]);
        const advertisedLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : undefined;
        if (advertisedLength && advertisedLength > this.maxDownloadBytes) {
          response.destroy();
          throw new HomeboxMcpError("validation", `Download exceeds HOMEBOX_MCP_MAX_DOWNLOAD_BYTES (${this.maxDownloadBytes})`);
        }

        try {
          const target = await this.prepareSaveTarget(options, contentType);
          const { savedPath, contentLength } = await this.writeChunksToTarget(target, response as AsyncIterable<Uint8Array>, this.maxDownloadBytes);
          return this.savedDownloadResult(savedPath, contentType, contentLength);
        } catch (error) {
          response.destroy();
          throw error;
        }
      }
      throw new HomeboxMcpError("validation", "Public URL redirect limit exceeded");
    } catch (error) {
      if (error instanceof HomeboxMcpError) throw error;
      if (externalSignal?.aborted) throw new HomeboxMcpError("network", "Public URL fetch was cancelled");
      if ((error as Error).name === "AbortError") throw new HomeboxMcpError("network", `Public URL fetch timed out after ${this.timeoutMs}ms`);
      throw new HomeboxMcpError("network", `Public URL fetch failed: ${(error as Error).message}`);
    } finally {
      clear();
    }
  }

  private savedDownloadResult(savedPath: string, contentType: string | undefined, contentLength: number): SavedDownload {
    return {
      savedPath,
      relativePath: relative(resolve(this.localFileRoot as string), savedPath),
      fileName: basename(savedPath),
      contentType,
      contentLength,
    };
  }

  private async prepareSaveTarget(options: SaveDownloadOptions, contentType: string | undefined): Promise<{ directory: string; fileName: string; unique: boolean }> {
    if (!this.allowLocalWrites) {
      throw new HomeboxMcpError("validation", "Local file writes are disabled. Set HOMEBOX_MCP_ALLOW_LOCAL_WRITES=true or omit saveTo/saveDirectory.");
    }
    if (!this.localFileRoot) {
      throw new HomeboxMcpError("validation", "saveTo/saveDirectory is disabled. Configure HOMEBOX_MCP_LOCAL_FILE_ROOT to enable saving downloads.");
    }
    if ((options.saveTo === undefined) === (options.saveDirectory === undefined)) {
      throw new HomeboxMcpError("validation", "Provide exactly one of saveTo or saveDirectory");
    }

    const root = resolve(this.localFileRoot);
    let directory: string;
    let preferredName: string;
    let unique = false;

    if (options.saveTo !== undefined) {
      const requested = isAbsolute(options.saveTo) ? options.saveTo : resolve(root, options.saveTo);
      directory = await realpath(dirname(requested)).catch(() => {
        throw new HomeboxMcpError("validation", "saveTo parent directory must exist");
      });
      if (!pathIsWithin(root, directory)) {
        throw new HomeboxMcpError("validation", "saveTo must resolve beneath HOMEBOX_MCP_LOCAL_FILE_ROOT");
      }
      preferredName = basename(requested);
      if (!preferredName || preferredName === "." || preferredName === "..") {
        throw new HomeboxMcpError("validation", "saveTo must include a file name");
      }
    } else {
      const requestedDirectory = isAbsolute(options.saveDirectory!) ? options.saveDirectory! : resolve(root, options.saveDirectory!);
      directory = await realpath(requestedDirectory).catch(() => {
        throw new HomeboxMcpError("validation", "saveDirectory must exist");
      });
      if (!pathIsWithin(root, directory)) {
        throw new HomeboxMcpError("validation", "saveDirectory must resolve beneath HOMEBOX_MCP_LOCAL_FILE_ROOT");
      }
      if (!(await stat(directory)).isDirectory()) {
        throw new HomeboxMcpError("validation", "saveDirectory must be a directory");
      }
      preferredName = options.fileName ?? "attachment";
      unique = true;
    }

    return { directory, fileName: safeDownloadFileName(preferredName, contentType), unique };
  }

  private async writeChunksToTarget(target: { directory: string; fileName: string; unique: boolean }, chunks: AsyncIterable<Uint8Array>, limit: number): Promise<{ savedPath: string; contentLength: number }> {
    const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
    const tempDirectory = this.downloadTempDir();
    const tempPath = join(tempDirectory, `download-${randomUUID()}.part`);
    let handle: FileHandle;
    try {
      // Created on every use, because another instance may have removed it as stale.
      await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
      handle = await open(tempPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
    } catch (error) {
      throw new HomeboxMcpError("validation", `Could not create the download file (${errorCode(error)}). saveTo and saveDirectory need a writable HOMEBOX_MCP_LOCAL_FILE_ROOT.`);
    }

    let total = 0;
    let written = 0;
    try {
      for await (const chunk of chunks) {
        throwIfAborted();
        total += chunk.byteLength;
        if (total > limit) throw new HomeboxMcpError("validation", `Download exceeds HOMEBOX_MCP_MAX_DOWNLOAD_BYTES (${limit})`);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
          if (bytesWritten <= 0) throw new HomeboxMcpError("validation", "Could not write the download file");
          offset += bytesWritten;
          written += bytesWritten;
        }
      }
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      if (error instanceof HomeboxMcpError) throw error;
      throw new HomeboxMcpError("validation", "Could not write the download file");
    }

    let closed = false;
    try {
      throwIfAborted();
      await handle.close();
      closed = true;
      const savedPath = await this.publishDownloadFile(tempPath, target);
      return { savedPath, contentLength: written };
    } catch (error) {
      if (!closed) await handle.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      if (error instanceof HomeboxMcpError) throw error;
      throw new HomeboxMcpError("validation", "Could not write the download file");
    }
  }

  private async publishDownloadFile(tempPath: string, target: { directory: string; fileName: string; unique: boolean }): Promise<string> {
    const extension = extname(target.fileName);
    const stem = extension ? target.fileName.slice(0, -extension.length) : target.fileName;
    const attempts = target.unique ? 100 : 1;

    for (let index = 0; index < attempts; index += 1) {
      throwIfAborted();
      const candidate = join(target.directory, index === 0 ? target.fileName : `${stem}-${index}${extension}`);
      try {
        await link(tempPath, candidate);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (target.unique && code === "EEXIST") continue;
        if (code === "EEXIST") throw new HomeboxMcpError("validation", "saveTo already exists; choose another path or use saveDirectory");
        if (code === "EPERM" || code === "EACCES") {
          throw new HomeboxMcpError("validation", `Could not publish the download file: permission denied (${code}). Check HOMEBOX_MCP_LOCAL_FILE_ROOT permissions.`);
        }
        if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(code ?? "")) {
          throw new HomeboxMcpError("validation", `Could not publish the download file: hard links are not supported on this filesystem (${code}). Move HOMEBOX_MCP_LOCAL_FILE_ROOT to a supported filesystem.`);
        }
        throw new HomeboxMcpError("validation", "Could not create the download file");
      }
      await unlink(tempPath).catch(() => undefined);
      return candidate;
    }
    throw new HomeboxMcpError("validation", "Could not find a free file name in saveDirectory");
  }

  async apiRequest(method: string, path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request(method, this.safeApiPath(path), options);
  }

  private async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    return this.rawRequest(method, path, options, false, async (response) => {
      if (response.status === 204) return undefined as T;
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) return response.json() as Promise<T>;
      return response.text() as Promise<T>;
    });
  }

  private async rawRequest<T>(method: string, path: string, options: RequestOptions, allowRedirect: boolean, consume: (response: Response) => Promise<T>): Promise<T> {
    const streamedBody = options.body instanceof StreamedMultipartBody ? options.body : undefined;
    const externalSignal = requestSignal();
    const { signal, clear } = timeoutSignal(this.timeoutMs, externalSignal);
    try {
      if (this.readOnly && printsLabel(path, options.query)) {
        throw new HomeboxMcpError("validation", "Read-only mode (HOMEBOX_MCP_READ_ONLY) blocks printing. Get the label without print instead.");
      }
      if (this.readOnly && !isReadOnlyAllowed(method, path)) {
        throw new HomeboxMcpError("validation", `Read-only mode (HOMEBOX_MCP_READ_ONLY) blocks ${method.toUpperCase()} ${path.split("?")[0]}. Disable read-only mode to make changes.`);
      }
      if (!this.allowDestructive && deletesData(method, path)) {
        throw new HomeboxMcpError("validation", `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false blocks ${method.toUpperCase()} ${path.split("?")[0]}, because it removes or replaces data.`);
      }
      if (!this.allowExternalUrls && canSetExternalUrl(method, path)) {
        throw new HomeboxMcpError("validation", `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false blocks ${method.toUpperCase()} ${path.split("?")[0]}, because it can store or call an external URL.`);
      }
      if (externalSignal?.aborted) throw new HomeboxMcpError("network", "Homebox API request was cancelled");
      const headers = new Headers(options.headers);
      const collectionId = options.token ? currentCollection() : undefined;
      if (options.token) headers.set("Authorization", authHeader(options.token));
      if (collectionId) headers.set("X-Tenant", collectionId);
      const isFormData = typeof FormData !== "undefined" && options.body instanceof FormData;
      const init: RequestInit & { duplex?: "half" } = { method: method.toUpperCase(), headers, signal, redirect: "manual" };
      if (options.body !== undefined) {
        if (isFormData) {
          init.body = options.body as BodyInit;
        } else if (streamedBody) {
          headers.set("Content-Type", streamedBody.contentType);
          headers.set("Content-Length", String(streamedBody.contentLength));
          init.body = streamedBody.stream as BodyInit;
          init.duplex = "half";
        } else {
          headers.set("Content-Type", "application/json");
          init.body = JSON.stringify(options.body);
        }
      }

      const response = await fetch(this.url(path, options.query), init);
      if (!response.ok && !(allowRedirect && isRedirectStatus(response.status))) await this.throwResponseError(response, collectionId);
      return await consume(response);
    } catch (error) {
      if (error instanceof HomeboxMcpError) throw error;
      if (externalSignal?.aborted) throw new HomeboxMcpError("network", "Homebox API request was cancelled");
      if ((error as Error).name === "AbortError") throw new HomeboxMcpError("network", `Homebox API timed out after ${this.timeoutMs}ms`);
      throw new HomeboxMcpError("network", `Homebox API request failed: ${(error as Error).message}`);
    } finally {
      if (streamedBody) await streamedBody.stream.cancel().catch(() => undefined);
      clear();
    }
  }

  private async throwResponseError(response: Response, collectionId?: string): Promise<never> {
    const text = await response.text().catch(() => "");
    if (response.status === 403 && collectionId) {
      throw new HomeboxMcpError("auth", `Homebox denied access to collection ${collectionId} (403). Check the collection ID. Owner-only actions also need the owner role in that collection.`, response.status);
    }
    if (response.status === 401 || response.status === 403) {
      throw new HomeboxMcpError("auth", `Homebox authorization failed (${response.status}). Login again or refresh the session.`, response.status);
    }
    if (response.status === 404) throw new HomeboxMcpError("not_found", `Homebox endpoint or resource not found (${response.status}): ${text}`, response.status);
    throw new HomeboxMcpError("homebox", `Homebox API error (${response.status}): ${text}`, response.status);
  }

  private url(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(`${this.baseUrl.replace(/\/+$/, "")}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private safeApiPath(path: string): string {
    if (/^https?:\/\//i.test(path)) throw new HomeboxMcpError("validation", "Path must be relative, not an absolute URL");
    const normalized = path.startsWith("/") ? path : `/${path}`;
    const rawPath = normalized.split(/[?#]/, 1)[0];
    if (normalized.includes("#") || rawPath.includes("\\") || /%(?:2e|2f|5c|25)/i.test(rawPath)) {
      throw new HomeboxMcpError("validation", "Path must not contain fragments, backslashes, encoded separators, or encoded dot segments");
    }
    const base = new URL(this.baseUrl);
    const resolved = new URL(normalized, base);
    if (resolved.origin !== base.origin || !resolved.pathname.startsWith(API_PREFIX)) {
      throw new HomeboxMcpError("validation", "Path must start with /api/v1/");
    }
    return `${resolved.pathname}${resolved.search}`;
  }

  private async downloadFile(path: string, token: string, query?: Record<string, QueryValue>, beforeRedirect?: () => Promise<void>): Promise<DownloadedFile> {
    return this.rawRequest("GET", path, { token, query }, true, async (response) => {
      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get("location");
        if (!location) throw new HomeboxMcpError("validation", "Download redirect did not include Location header");
        await beforeRedirect?.();
        const target = new URL(location, response.url || this.url(path, query));
        const fetched = await fetchPublicUrlLimited(target.toString(), this.timeoutMs, this.maxDownloadBytes, "Download exceeds HOMEBOX_MCP_MAX_DOWNLOAD_BYTES");
        return downloadedFile(fetched.buffer, headerValue(fetched.headers["content-type"]));
      }

      const contentLengthHeader = response.headers.get("content-length");
      const advertisedLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : undefined;
      if (advertisedLength && advertisedLength > this.maxDownloadBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new HomeboxMcpError("validation", `Download exceeds HOMEBOX_MCP_MAX_DOWNLOAD_BYTES (${this.maxDownloadBytes})`);
      }
      const buffer = await readFetchResponseLimited(response, this.maxDownloadBytes, `Download exceeds HOMEBOX_MCP_MAX_DOWNLOAD_BYTES (${this.maxDownloadBytes})`);
      return downloadedFile(buffer, response.headers.get("content-type") ?? undefined);
    });
  }

  private async multipartFileStream(fieldName: string, filePath: string, fileName?: string, contentType?: string, fields: Record<string, unknown> = {}): Promise<StreamedMultipartBody> {
    const { resolvedPath, handle, size } = await this.openLocalFile(filePath);
    try {
      const boundary = `----homebox-mcp-${randomUUID()}`;
      const resolvedFileName = safeFileName(fileName ?? basename(resolvedPath), "attachment");
      const name = multipartHeaderValue(resolvedFileName);
      const head = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${multipartHeaderValue(fieldName)}"; filename="${name}"\r\n` +
          `Content-Type: ${multipartContentType(contentType)}\r\n\r\n`,
      );
      const tailParts: string[] = [];
      for (const [key, value] of Object.entries({ ...fields, name: fields.name ?? resolvedFileName })) {
        if (value === undefined || value === null) continue;
        tailParts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${multipartHeaderValue(key)}"\r\n\r\n${String(value)}\r\n`);
      }
      tailParts.push(`--${boundary}--\r\n`);
      const tail = Buffer.from(`\r\n${tailParts.join("")}`);

      let position = 0;
      let phase: "head" | "file" | "tail" | "done" = "head";
      let closed = false;
      const closeHandle = async () => {
        if (closed) return;
        closed = true;
        await handle.close().catch(() => undefined);
      };
      const stream = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            throwIfAborted();
            if (phase === "head") {
              phase = "file";
              controller.enqueue(head);
              return;
            }
            if (phase === "file") {
              if (position < size) {
                const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - position));
                const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, position);
                if (bytesRead === 0) throw new HomeboxMcpError("validation", "Local file changed while it was being uploaded");
                position += bytesRead;
                controller.enqueue(chunk.subarray(0, bytesRead));
                return;
              }
              phase = "tail";
            }
            phase = "done";
            controller.enqueue(tail);
            controller.close();
            await closeHandle();
          } catch (error) {
            await closeHandle();
            controller.error(error);
          }
        },
        cancel: closeHandle,
      });
      return new StreamedMultipartBody(stream, `multipart/form-data; boundary=${boundary}`, head.byteLength + size + tail.byteLength);
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  private multipartFile(fieldName: string, fileName: string, base64: string, contentType?: string, fields: Record<string, unknown> = {}): FormData {
    const bytes = decodeBase64(base64);
    if (bytes.byteLength > this.maxUploadBytes) {
      throw new HomeboxMcpError("validation", `Upload exceeds HOMEBOX_MCP_MAX_UPLOAD_BYTES (${this.maxUploadBytes})`);
    }
    const form = new FormData();
    const blob = new Blob([bytes], { type: multipartContentType(contentType) });
    form.append(fieldName, blob, safeFileName(fileName, "attachment"));
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null) form.append(key, String(value));
    }
    return form;
  }
}

export function authHeader(token: string): string {
  const trimmed = token.trim();
  return trimmed.startsWith("Bearer ") ? trimmed : `Bearer ${trimmed}`;
}

function timeoutSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: external ? AbortSignal.any([controller.signal, external]) : controller.signal,
    clear: () => clearTimeout(timeout),
  };
}

async function requestPublicUrl(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const { address } = await resolveSafeAddress(hostname);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const isTls = url.protocol === "https:";
  const createConnection = () => {
    const socket = net.createConnection({ host: address, port, signal });
    if (!isTls) return socket;
    return tls.connect({
      socket,
      servername: isIP(hostname) ? undefined : hostname,
      rejectUnauthorized: true,
      checkServerIdentity: (_serverName, certificate) => tls.checkServerIdentity(hostname, certificate),
    });
  };
  const options: https.RequestOptions = {
    protocol: url.protocol,
    hostname,
    port,
    path: `${url.pathname}${url.search}`,
    method: "GET",
    signal,
    createConnection,
    headers: { Accept: "*/*", "User-Agent": "homebox-mcp" },
  };
  const requestFn = isTls ? https.request : http.request;

  return new Promise((resolve, reject) => {
    const req = requestFn(options, resolve);
    req.on("error", reject);
    req.end();
  });
}

async function fetchPublicUrlLimited(rawUrl: string, timeoutMs: number, limit: number, limitLabel: string): Promise<{ url: URL; headers: IncomingMessage["headers"]; buffer: Buffer }> {
  let current = publicHttpUrl(rawUrl);
  const externalSignal = requestSignal();
  const { signal, clear } = timeoutSignal(timeoutMs, externalSignal);
  try {
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const response = await requestPublicUrl(current, signal);
      if (isRedirectStatus(response.statusCode ?? 0)) {
        response.destroy();
        const location = headerValue(response.headers.location);
        if (!location) throw new HomeboxMcpError("validation", "Public URL redirect did not include Location header");
        current = publicHttpUrl(new URL(location, current).toString());
        continue;
      }
      if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
        response.destroy();
        throw new HomeboxMcpError("network", `Public URL fetch failed (${response.statusCode})`);
      }
      const contentLengthHeader = headerValue(response.headers["content-length"]);
      const advertisedLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : undefined;
      if (advertisedLength && advertisedLength > limit) {
        response.destroy();
        throw new HomeboxMcpError("validation", `${limitLabel} (${limit})`);
      }
      const buffer = await readIncomingLimited(response, limit, `${limitLabel} (${limit})`);
      return { url: current, headers: response.headers, buffer };
    }
    throw new HomeboxMcpError("validation", "Public URL redirect limit exceeded");
  } catch (error) {
    if (error instanceof HomeboxMcpError) throw error;
    if (externalSignal?.aborted) throw new HomeboxMcpError("network", "Public URL fetch was cancelled");
    if ((error as Error).name === "AbortError") throw new HomeboxMcpError("network", `Public URL fetch timed out after ${timeoutMs}ms`);
    throw new HomeboxMcpError("network", `Public URL fetch failed: ${(error as Error).message}`);
  } finally {
    clear();
  }
}

async function resolveSafeAddress(hostname: string, family?: number): Promise<{ address: string; family: 4 | 6 }> {
  const familyOption = family === 4 || family === 6 ? family : 0;
  let addresses = await dnsLookup(hostname, { all: true, family: familyOption, verbatim: true });
  if (addresses.length === 0 || !addresses.some((a) => a.address)) {
    addresses = await dnsLookup(hostname, { all: true, family: familyOption });
  }
  const valid = addresses.filter((a) => typeof a.address === "string" && a.address);
  if (valid.length === 0) throw new HomeboxMcpError("validation", `Public URL host '${hostname}' did not resolve`);
  const blocked = valid.filter(({ address }) => isBlockedIp(address));
  if (blocked.length > 0) throw new HomeboxMcpError("validation", `Public URL host '${hostname}' resolves to private, loopback, link-local, multicast, or reserved address`);
  const first = valid[0];
  return { address: first.address, family: (typeof first.family === "number" ? first.family : isIP(first.address) === 6 ? 6 : 4) as 4 | 6 };
}

async function readFetchResponseLimited(response: Response, limit: number, message: string): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new HomeboxMcpError("validation", message);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function* responseChunks(response: Response): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return;
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      yield value;
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readIncomingLimited(response: IncomingMessage, limit: number, message: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response) {
    throwIfAborted();
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.byteLength;
    if (total > limit) {
      response.destroy();
      throw new HomeboxMcpError("validation", message);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

async function readFileHandleLimited(handle: FileHandle, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    throwIfAborted();
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > limit) throw new HomeboxMcpError("validation", `Local file exceeds HOMEBOX_MCP_MAX_UPLOAD_BYTES (${limit})`);
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

function downloadedFile(buffer: Buffer, contentType: string | undefined): DownloadedFile {
  const text = contentType && /^(text\/|application\/(json|xml|csv)|.*\+json)/i.test(contentType) ? buffer.toString("utf8") : undefined;
  return { contentType, contentLength: buffer.byteLength, base64: buffer.toString("base64"), text };
}

function mediaType(value: string | undefined): string | undefined {
  return value?.split(";", 1)[0].trim().toLowerCase() || undefined;
}

const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"]);
const HEIF_CONTAINERS = new Set(["meta", "iprp", "ipco"]);

/** Containers wait in a list instead of a recursive call, because a crafted file can nest thousands of them. */
function heifPixelCount(buffer: Buffer): number | undefined {
  let maxPixels = 0;
  let found = false;

  const pending: Array<[start: number, end: number]> = [[0, buffer.length]];
  for (let range = pending.pop(); range; range = pending.pop()) {
    const end = range[1];
    let offset = range[0];
    while (offset + 8 <= end) {
      const size = buffer.readUInt32BE(offset);
      const type = buffer.toString("ascii", offset + 4, offset + 8);
      const header = size === 1 ? 16 : 8;
      if (offset + header > end) break;
      const boxSize = size === 1 ? Number(buffer.readBigUInt64BE(offset + 8)) : size === 0 ? end - offset : size;
      if (boxSize < header || offset + boxSize > end) break;
      const body = offset + header;
      const bodyEnd = offset + boxSize;

      if (type === "ispe" && bodyEnd - body >= 12) {
        const width = buffer.readUInt32BE(body + 4);
        const height = buffer.readUInt32BE(body + 8);
        if (width > 0 && height > 0) {
          found = true;
          maxPixels = Math.max(maxPixels, width * height);
        }
      } else if (HEIF_CONTAINERS.has(type)) {
        pending.push([body + (type === "meta" ? 4 : 0), bodyEnd]);
      }
      offset += boxSize;
    }
  }
  return found ? maxPixels : undefined;
}

function detectImageContentType(buffer: Buffer): string | undefined {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp" && HEIF_BRANDS.has(buffer.toString("ascii", 8, 12))) return "image/heic";
  return undefined;
}

function assertMatchingImageContentType(provided: string | undefined, detected: string): void {
  const normalized = mediaType(provided);
  if (!normalized) return;
  const aliases: Record<string, string> = {
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/x-png": "image/png",
    "image/heif": "image/heic",
    "image/heic-sequence": "image/heic",
    "image/heif-sequence": "image/heic",
  };
  if ((aliases[normalized] ?? normalized) !== detected) {
    throw new HomeboxMcpError("validation", `Image Content-Type ${normalized} does not match detected file type ${detected}`);
  }
}

async function createSnapshotDirectory(): Promise<string> {
  try {
    return await mkdtemp(join(await realpath(tmpdir()), SNAPSHOT_DIRECTORY_PREFIX));
  } catch (error) {
    throw new HomeboxMcpError("io", `Could not create a private temporary copy of the file (${errorCode(error)}). The system temporary directory of the server must exist and be writable.`);
  }
}

async function removeStaleDirectories(base: string, prefix: string, cutoff: number, ownerId?: number): Promise<number> {
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const candidate = join(base, entry.name);
    try {
      const info = await lstat(candidate);
      if (!info.isDirectory() || info.mtimeMs >= cutoff) continue;
      if (ownerId !== undefined && info.uid !== ownerId) continue;
      await rm(candidate, { recursive: true, force: true });
      removed += 1;
    } catch {
      // A concurrent process may have removed it.
    }
  }
  return removed;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown error";
}

function attachmentsOf(entity: unknown): JsonObject[] {
  const attachments = (entity as JsonObject | null | undefined)?.attachments;
  return Array.isArray(attachments) ? (attachments as JsonObject[]) : [];
}

/**
 * Homebox v0.27.1 answers 201 with the unchanged entity when its database is busy and the attachment is lost.
 * A response without an attachment list says nothing about the result, so it passes.
 */
function assertAttachmentStored(response: unknown, knownIds: Set<unknown>, title: string): void {
  if (typeof response !== "object" || response === null || !("attachments" in response)) return;
  if (attachmentsOf(response).some((attachment) => !knownIds.has(attachment.id) && mayBeStoredAs(attachment, title))) return;
  throw new HomeboxMcpError(
    "homebox",
    `Homebox reported success but did not store "${title}". This can happen when Homebox handles several writes at the same time. The file is not saved: upload it again, one upload at a time.`,
  );
}

/** Homebox removes ".." from file names, so titles are compared without it. An attachment without a title may be any file. */
export function mayBeStoredAs(attachment: JsonObject, fileName: string): boolean {
  const storedTitle = (value: string) => value.replaceAll("..", "");
  return typeof attachment.title !== "string" || storedTitle(attachment.title) === storedTitle(fileName);
}

/** Buffer.from skips characters that are not base64, so bad input would be stored as a damaged file. */
function decodeBase64(base64: string): Buffer<ArrayBuffer> {
  const compact = base64.replace(/\s+/g, "");
  const digits = compact.replace(/={1,2}$/, "");
  if (!/^[A-Za-z0-9+/_-]*$/.test(digits) || digits.length % 4 === 1) {
    throw new HomeboxMcpError("validation", "base64 is not valid base64 data, so nothing was uploaded. Send only the encoded file content, without a data: prefix.");
  }
  return Buffer.from(digits, "base64");
}

function pathIsWithin(root: string, candidate: string): boolean {
  const normalize = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const fromRoot = relative(normalize(root), normalize(candidate));
  return fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
}

function isRedirectStatus(status: number): boolean {
  return [301, 302, 303, 307, 308].includes(status);
}

function isReadOnlyAllowed(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return true;
  if (verb !== "POST") return false;
  const pathname = path.split("?")[0];
  return pathname === "/api/v1/users/login" || pathname === "/api/v1/users/logout" || pathname === "/api/v1/users/logout/all";
}

/** What a proxy in front of Homebox might route to, not only the literal spelling. */
function routedPath(path: string): string {
  return path
    .split("?")[0]
    .replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\/{2,}/g, "/")
    .toLowerCase();
}

/**
 * Notifiers hold destination URLs, and a group import restores them without Homebox validating them.
 * An external attachment is a link that a later download follows.
 */
function canSetExternalUrl(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS" || verb === "DELETE") return false;
  return /^\/api\/v1\/(notifiers|group\/import|entities\/[^/]+\/attachments\/external)(\/|;|$)/.test(routedPath(path));
}

/**
 * Every DELETE, the two actions that remove data with a POST, and the CSV import, which replaces the whole item of a
 * known import reference and clears what the file does not contain. An edit that overwrites a value is not covered.
 */
function deletesData(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === "DELETE") return true;
  if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return false;
  return /^\/api\/v1\/(actions\/(wipe-inventory|zero-item-time-fields)|entities\/import)(\/|;|$)/.test(routedPath(path));
}

/** Homebox sends a label to its printer on GET, so the method alone does not show that this is not a read. */
function printsLabel(path: string, query: Record<string, QueryValue> = {}): boolean {
  if (!/^\/api\/v1\/labelmaker(\/|;|$)/.test(routedPath(path))) return false;
  const values = [query.print, ...new URLSearchParams(path.split("?")[1] ?? "").getAll("print")];
  return values.some((value) => value !== undefined && value !== null && String(value) !== "false");
}

function headerValue(value: string | string[] | number | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value === undefined ? undefined : String(value);
}

export function publicHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new HomeboxMcpError("validation", `Invalid public URL: ${(error as Error).message}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new HomeboxMcpError("validation", "Public URL must use http or https");
  if (url.username || url.password) throw new HomeboxMcpError("validation", "Public URL must not include credentials");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) throw new HomeboxMcpError("validation", "Public URL must not target localhost");
  if (isBlockedIp(host)) throw new HomeboxMcpError("validation", "Public URL must not target private, loopback, link-local, multicast, or reserved addresses");
  return url;
}

export function mergeEntityForPut(current: JsonObject, patch: JsonObject): JsonObject {
  const merged: JsonObject = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "fields" && Array.isArray(value)) {
      merged.fields = mergeFields(Array.isArray(merged.fields) ? merged.fields : [], value as unknown[]);
    } else if (key === "purchaseTime") {
      merged.purchaseDate = value;
    } else if (key === "soldTime") {
      merged.soldDate = value;
    } else if (key === "syncChildItemsLocations") {
      merged.syncChildEntityLocations = value;
    } else if (key !== "tags" && key !== "location") {
      merged[key] = value;
    }
  }

  if (merged.purchaseDate === undefined && patch.purchaseTime === undefined && current.purchaseDate !== undefined) {
    merged.purchaseDate = current.purchaseDate;
  }

  if (patch.parentId !== undefined && patch.locationId === undefined) delete merged.locationId;

  const parent = current.parent as JsonObject | undefined;
  if (merged.parentId === undefined) {
    if (typeof patch.parentId === "string") merged.parentId = patch.parentId;
    else if (typeof parent?.id === "string") merged.parentId = parent.id;
  }

  if (merged.tagIds === undefined && Array.isArray(current.tags)) {
    const tagIds = current.tags.map((tag) => (tag as JsonObject).id).filter((id): id is string => typeof id === "string");
    if (tagIds.length > 0) merged.tagIds = tagIds;
  }

  delete merged.parent;
  delete merged.entityType;
  delete merged.tags;
  delete merged.location;
  return merged;
}

export function normalizeEntityPayload(body: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === "purchaseTime") {
      if (out.purchaseDate === undefined) out.purchaseDate = value;
    } else if (key === "soldTime") {
      if (out.soldDate === undefined) out.soldDate = value;
    } else if (key === "syncChildItemsLocations") {
      if (out.syncChildEntityLocations === undefined) out.syncChildEntityLocations = value;
    } else if (key === "fields" && Array.isArray(value)) {
      out.fields = (value as unknown[]).map(normalizeField).filter((f): f is JsonObject => Boolean(f));
    } else if (key !== "location" && key !== "parent" && key !== "entityType" && key !== "tags") {
      out[key] = value;
    }
  }
  if (out.purchaseDate === undefined && body.purchaseTime === undefined && body.purchaseDate !== undefined) out.purchaseDate = body.purchaseDate;
  return out;
}

function normalizeField(field: unknown): JsonObject | undefined {
  if (!field || typeof field !== "object" || Array.isArray(field)) return undefined;
  const f = field as JsonObject;
  const out: JsonObject = { ...f };
  if (typeof out.type !== "string") out.type = "text";
  if (out.parent !== undefined) delete out.parent;
  if (out.entityType !== undefined) delete out.entityType;
  return out;
}

const TEMPLATE_FIELDS = [
  "name",
  "description",
  "notes",
  "defaultName",
  "defaultDescription",
  "defaultQuantity",
  "defaultManufacturer",
  "defaultModelNumber",
  "defaultWarrantyDetails",
  "defaultInsured",
  "defaultLifetimeWarranty",
  "defaultLocationId",
  "defaultTagIds",
  "includeWarrantyFields",
  "includePurchaseFields",
  "includeSoldFields",
  "fields",
];

/** Homebox replaces the whole record on PUT, so `fields` that are missing in `changes` keep their current value. */
function withCurrent(current: JsonObject, fields: string[], changes: JsonObject): JsonObject {
  const body = { ...changes };
  for (const field of fields) if (body[field] === undefined) body[field] = current[field];
  return body;
}

function findRecord(records: unknown, id: string, label: string): JsonObject {
  const record = (Array.isArray(records) ? records : []).map(objectRecord).find((candidate) => candidate?.id === id);
  if (!record) throw new HomeboxMcpError("not_found", `${label} ${id} was not found in this collection. Nothing was changed.`);
  return record;
}

/** User endpoints wrap their data in `item`. */
function itemOf(response: unknown): JsonObject {
  const item = objectRecord(objectRecord(response)?.item);
  if (!item) throw new HomeboxMcpError("homebox", "Homebox did not return the current user data, so nothing was changed.");
  return item;
}

/** Homebox reads the cost as text and answers 500 for a number. An empty date means that there is no date. */
function maintenancePayload(body: JsonObject): JsonObject {
  const payload = { ...body };
  if (typeof payload.cost === "number") payload.cost = String(payload.cost);
  for (const date of ["scheduledDate", "completedDate"]) if (payload[date] === null) payload[date] = "";
  return payload;
}

/** Homebox templates store only the text of a custom field, so a value of any type becomes text. */
function templatePayload(changes: JsonObject & { customFields?: CustomFieldValues }, currentFields?: unknown): JsonObject {
  const { customFields, ...body } = changes;
  if (!customFields) return body;
  const texts = Object.entries(customFields).map(([name, value]) => [name, value === null ? null : String(value)]);
  return { ...body, fields: applyCustomFields(Array.isArray(currentFields) ? currentFields : [], Object.fromEntries(texts)) };
}

/** Sets or removes custom fields by name and keeps all others. */
function applyCustomFields(existing: unknown[], values: CustomFieldValues): unknown[] {
  let fields = [...existing];
  for (const [name, value] of Object.entries(values)) {
    const index = fields.findIndex((field) => fieldsMatch(field, { name }));
    if (value === null) fields = fields.filter((field) => !fieldsMatch(field, { name }));
    else if (index < 0) fields.push({ name, ...customFieldValue(value) });
    else {
      const { id, name: currentName, type } = objectRecord(fields[index]) ?? {};
      fields[index] = { id, name: currentName, ...customFieldValue(value, type) };
    }
  }
  return fields;
}

/** A new field is text, because Homebox v0.26 cannot update other types. A number or boolean field keeps its type when the value fits. */
function customFieldValue(value: string | number | boolean, currentType?: unknown): JsonObject {
  if (currentType === "number" && Number.isInteger(value)) return { type: "number", numberValue: value };
  if (currentType === "boolean" && typeof value === "boolean") return { type: "boolean", booleanValue: value };
  return { type: "text", textValue: String(value) };
}

function mergeFields(existing: unknown[], incoming: unknown[]): unknown[] {
  const used = new Set<number>();
  const merged = existing.map((current) => {
    const matchIndex = incoming.findIndex((candidate, index) => !used.has(index) && fieldsMatch(current, candidate));
    if (matchIndex < 0) return current;
    used.add(matchIndex);
    const currentRecord = objectRecord(current);
    const incomingRecord = objectRecord(incoming[matchIndex]);
    if (!currentRecord || !incomingRecord) return incoming[matchIndex];
    const replacement: JsonObject = { ...currentRecord, ...incomingRecord };
    if (incomingRecord.id !== undefined || currentRecord.id !== undefined) replacement.id = currentRecord.id ?? incomingRecord.id;
    return replacement;
  });
  return [...merged, ...incoming.filter((_, index) => !used.has(index))];
}

function fieldsMatch(left: unknown, right: unknown): boolean {
  const a = objectRecord(left);
  const b = objectRecord(right);
  if (!a || !b) return false;
  if (typeof a.id === "string" && typeof b.id === "string" && a.id === b.id) return true;
  return typeof a.name === "string" && typeof b.name === "string" && a.name.trim().toLocaleLowerCase() === b.name.trim().toLocaleLowerCase();
}

function objectRecord(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function normalizeTokenResponse(response: LoginResponse, operation: string): LoginResponse {
  const token = response.token ?? response.raw;
  if (!token) throw new HomeboxMcpError("auth", `Homebox ${operation} response did not include a token`);
  return { ...response, token };
}

function fileNameFromUrl(url: URL): string | undefined {
  const name = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() ?? "").trim();
  return name || undefined;
}

function multipartHeaderValue(value: string): string {
  return value.replace(/[\r\n"]/g, "_");
}

const MIME_TYPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\s*;\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+|"(?:[^"\\\r\n]|\\.)*"))*$/;

function multipartContentType(value: string | undefined): string {
  const normalized = value?.trim();
  if (!normalized) return "application/octet-stream";
  if (/[\u0000-\u001f\u007f]/.test(normalized) || !MIME_TYPE.test(normalized)) {
    throw new HomeboxMcpError("validation", "contentType must be a valid MIME type without control characters");
  }
  return normalized;
}

function jpegFileName(value: string): string {
  const extension = extname(value);
  const stem = extension ? value.slice(0, -extension.length) : value;
  return `${stem || "photo"}.jpg`;
}

function safeFileName(value: string, fallback = "photo"): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || fallback;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "application/json": ".json",
  "application/pdf": ".pdf",
  "application/xml": ".xml",
  "application/zip": ".zip",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "text/csv": ".csv",
  "text/plain": ".txt",
  "text/xml": ".xml",
};

function safeDownloadFileName(value: string, contentType?: string): string {
  const sanitized = value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "attachment";
  if (extname(sanitized)) return sanitized;
  const extension = contentType ? MIME_EXTENSIONS[mediaType(contentType) ?? ""] : undefined;
  return extension ? `${sanitized}${extension}` : sanitized;
}

function isBlockedIp(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  const ipVersion = isIP(normalized);
  if (ipVersion === 4) return isBlockedIpv4(normalized);
  if (ipVersion === 6) return isBlockedIpv6(normalized);
  return false;
}

function isBlockedIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => part < 0 || part > 255)) return true;
  const [a, b, c, d] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224 ||
    (a === 255 && b === 255 && c === 255 && d === 255)
  );
}

function isBlockedIpv6(host: string): boolean {
  return !GLOBAL_IPV6.check(host, "ipv6") || BLOCKED_IPV6.check(host, "ipv6") || host.toLowerCase().includes(":5efe:");
}

function createGlobalIpv6List(): net.BlockList {
  const list = new net.BlockList();
  list.addSubnet("2000::", 3, "ipv6");
  return list;
}

function createBlockedIpv6List(): net.BlockList {
  const list = new net.BlockList();
  const ranges: Array<[string, number]> = [
    ["::", 96],
    ["::", 128],
    ["::1", 128],
    ["::ffff:0:0", 96],
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["100::", 64],
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
    ["5f00::", 16],
    ["fc00::", 7],
    ["fec0::", 10],
    ["fe80::", 10],
    ["ff00::", 8],
  ];
  for (const [network, prefix] of ranges) list.addSubnet(network, prefix, "ipv6");
  return list;
}
