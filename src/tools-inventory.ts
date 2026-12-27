// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { z } from "zod";

import { HomeboxMcpError } from "./errors.js";
import type { EntityFilters } from "./homebox-client.js";
import { ADDS, EDITS, READS, type ToolRegistrar, arrayDataOutput, downloadedFileOutput, someChange } from "./tool-registrar.js";
import {
  type BulkUpsertResult,
  type CreateItemFullResult,
  cleanupDuplicatePhotos,
  createItemFull,
  findOrCreateLocation,
  resolveTags,
  setPrimaryPhoto,
  upsertItemsBulk,
} from "./workflows.js";

const id = (what: string) => z.string().min(1).describe(`${what} ID.`);
const itemId = id("Item");
const attachmentId = id("Attachment");
const pageSize = z.number().int().positive().max(500);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date in the form YYYY-MM-DD.");
const attachmentType = z.enum(["photo", "manual", "warranty", "attachment", "receipt"]);
const maintenanceStatus = z.enum(["scheduled", "completed", "both"]);
const workflowFieldValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.union([z.string(), z.number(), z.boolean()]))]);

const tagResolutionOutput = {
  requested: z.array(z.string()),
  resolved: z.array(z.object({ name: z.string(), id: z.string().optional(), created: z.boolean(), tag: z.unknown().optional() })),
  unresolved: z.array(z.string()).describe("Names without a tag."),
  toCreate: z.array(z.string()).describe("Tags that a call without dryRun would create."),
  dryRun: z.boolean(),
};
const locationResolutionOutput = {
  locationId: z.string().optional().describe("Missing when the location was not found."),
  location: z.unknown().optional(),
  path: z.array(z.string()),
  created: z.boolean(),
  matched: z.boolean(),
  dryRun: z.boolean(),
  toCreate: z.array(z.string()).describe("Path parts that a call without dryRun would create."),
  unresolved: z.string().optional().describe("First path part without a location."),
};
const primaryPhotoOutput = {
  itemId: z.string(),
  primary: z.boolean(),
  source: z.enum(["url", "base64", "file", "existing"]),
  url: z.string().optional(),
  fileName: z.string().optional(),
  contentType: z.string().optional(),
  contentLength: z.number().int().nonnegative().optional(),
  attachment: z.unknown().optional(),
  warnings: z.array(z.string()).optional(),
  reused: z.boolean().describe("true when the item already had this photo and nothing was uploaded."),
  primaryAttachmentId: z.string().optional(),
  previousPrimaryAttachmentIds: z.array(z.string()).describe("Photos that were primary before. They are still attached."),
};
const cleanupDuplicatePhotosOutput = {
  itemId: z.string(),
  keptPrimaryAttachmentId: z.string().optional(),
  deletedAttachmentIds: z.array(z.string()),
  failedAttachmentIds: z.array(z.string()).describe("Duplicates that could not be deleted. They are still attached; warnings has the reasons."),
  duplicateGroups: z.number(),
  warnings: z.array(z.string()),
};
const createItemOutput = {
  dryRun: z.boolean(),
  payload: z.unknown(),
  tags: z.unknown(),
  location: z.unknown().optional(),
  itemId: z.string().optional(),
  item: z.unknown().optional(),
  photo: z.unknown().optional(),
  warnings: z.array(z.string()).optional().describe("Requested tags or locations that were not found and therefore not set."),
  errors: z.array(z.unknown()).optional().describe("Steps that failed after the item was created."),
};
const bulkUpsertOutput = {
  dryRun: z.boolean(),
  created: z.array(z.unknown()),
  updated: z.array(z.unknown()),
  skipped: z.array(z.unknown()),
  errors: z.array(z.unknown()).describe("Failed entries. One with itemId was saved, but its stage details or photo failed."),
};

export function registerInventoryTools(tools: ToolRegistrar): void {
  registerItemTools(tools);
  registerLocationTools(tools);
  registerTagTools(tools);
  registerAttachmentTools(tools);
  registerMaintenanceTools(tools);
  registerReportTools(tools);
}

function registerItemTools(tools: ToolRegistrar): void {
  tools.add("list_items", {
    title: "List Items",
    description: [
      "Search and list items of a collection. Each entry is a summary with ID, asset ID, name, quantity, tags, location and price.",
      "Use homebox_get_item for notes, purchase details, custom fields and attachments of one item.",
      "Filters are combined with AND. Every match is returned unless pageSize is set, so set it for a large inventory.",
      "Locations are not included; use homebox_list_locations for them.",
    ],
    input: {
      ...tools.collection,
      q: z.string().optional().describe("Text to find in names, descriptions, serial and model numbers, manufacturers, notes, purchase sources, tag names and custom field values. Every word must match; put an exact phrase in double quotes."),
      assetId: z.string().min(1).optional().describe("Exact asset ID, for example 000-042. Also finds archived items and locations. Cannot be combined with other filters."),
      tags: z.array(z.string().min(1)).optional().describe("Tag IDs. An item with any of them matches."),
      matchAllTags: z.boolean().optional().describe("true requires all of the tags."),
      negateTags: z.boolean().optional().describe("true returns the items without the tags."),
      parentIds: z.array(z.string().min(1)).optional().describe("IDs of locations or items. Returns what is directly inside them, not in their sub-locations."),
      entityTypeIds: z.array(z.string().min(1)).optional().describe(tools.text("Entity type IDs.", "homebox_list_entity_types returns them.")),
      fields: z.array(z.string().min(1)).optional().describe(tools.text("Custom field filters as name=value, exact and case-sensitive. An item that fits any of them matches.", "homebox_list_custom_fields returns the names and values in use.")),
      hasPhoto: z.boolean().optional().describe("true returns only items with a photo, false only items without one."),
      includeArchived: z.boolean().optional().describe("Also return archived items. Default false."),
      orderBy: z.enum(["name", "createdAt", "updatedAt", "assetId", "quantity", "insured", "archived", "purchasePrice", "location"]).optional().describe("Default name."),
      orderDirection: z.enum(["asc", "desc"]).optional().describe("Default asc."),
      page: z.number().int().positive().optional().describe("Page number from 1. Needs pageSize."),
      pageSize: pageSize.optional().describe("Entries per page, at most 500. The result has the total count."),
    },
    hints: READS,
    run: ({ sessionKey, token, assetId, hasPhoto, ...filters }) => {
      const auth = tools.token({ sessionKey, token });
      const query: EntityFilters = {
        ...filters,
        ...(hasPhoto === undefined ? {} : hasPhoto ? { onlyWithPhoto: true } : { onlyWithoutPhoto: true }),
      };
      if (assetId === undefined) {
        checkPaging(filters);
        return tools.homebox.listEntities(auth, query);
      }
      const others = Object.entries({ ...filters, hasPhoto }).filter(([, value]) => value !== undefined).map(([name]) => name);
      if (others.length > 0) throw new HomeboxMcpError("validation", `assetId finds one exact asset, so it cannot be combined with: ${others.join(", ")}.`);
      return tools.homebox.getAssetByAssetId(auth, assetId);
    },
    done: "Items returned",
  });

  tools.add("get_item", {
    title: "Get Item",
    description: [
      "Get everything about one item: all fields, custom fields, tags, parent, location and the attachments with their IDs. Also works with a location ID.",
      "Use homebox_list_items to find the ID.",
      "Maintenance entries are not included; use homebox_list_maintenance for them.",
    ],
    input: { ...tools.collection, itemId },
    hints: READS,
    run: (args) => tools.homebox.getEntity(tools.token(args), args.itemId),
    done: "Item returned",
  });

  tools.add("create_item", {
    title: "Create Item",
    description: [
      "Create one item with all its details, tags, location, custom fields and photo in one call.",
      "It never checks for an existing item with the same name.",
      "Use homebox_upsert_items_bulk for several items or when the item may already exist.",
      "Use homebox_create_location for a location.",
      "When a step after the creation fails, the result has itemId and errors: finish that item instead of creating it again.",
    ],
    input: {
      ...tools.collection,
      ...newItemFields(tools),
      createMissingTags: z.boolean().optional().describe("Create the tags in labels that do not exist. Default false: they are skipped and listed in warnings."),
      createMissingLocation: z.boolean().optional().describe("Create the parts of locationName that do not exist. Default true."),
      dryRun: z.boolean().optional().describe("Only return the planned item and change nothing. Default false."),
    },
    output: createItemOutput,
    hints: ADDS,
    run: (args) => createItemFull(tools.homebox, tools.token(args), args),
    done: (result) => createItemMessage(tools, result),
  });

  tools.add("update_item", {
    title: "Update Item",
    description: [
      "Change fields of one item. Fields that are not in patch keep their value, but tagIds replaces all tags at once.",
      "To archive an item instead of deleting it, set archived to true.",
      "Also works with a location ID; homebox_update_location has the usual fields of a location.",
      "Use homebox_upsert_items_bulk to change several items.",
    ],
    input: {
      ...tools.collection,
      itemId,
      patch: z.strictObject(editedItemFields(tools))
        .refine((patch) => Object.values(patch).some((value) => value !== undefined), "patch must have at least one field to change.")
        .describe("Fields to change. An empty string clears a text or a date."),
    },
    hints: EDITS,
    run: (args) => tools.homebox.updateItem(tools.token(args), args.itemId, args.patch),
    done: "Item updated",
  });

  tools.add("delete_item", {
    title: "Delete Item",
    description: [
      "Permanently delete one item with its attachments, custom fields and maintenance entries. This cannot be undone.",
      "Items stored inside it are kept, but lose their parent and location.",
      "To keep the history of an item that is sold or thrown away, set archived to true with homebox_update_item instead.",
      "Use homebox_delete_location for a location.",
    ],
    input: { ...tools.collection, itemId },
    hints: EDITS,
    run: (args) => tools.homebox.deleteEntity(tools.token(args), args.itemId),
    done: "Item deleted",
  });

  tools.add("upsert_items_bulk", {
    title: "Upsert Items In Bulk",
    description: [
      "Create or update many items in one call, for example from an order or a list. An entry updates the item with the same externalAssetId, otherwise the same orderId and name, otherwise the same name; without a match it creates an item.",
      "An item that has a different externalAssetId or orderId is never matched by a weaker key. An item with such an identifier is not matched by name when the entry has none: a new item is created with a warning.",
      "An update changes only the given fields. The same item is never written twice in one call; the repeated entry is reported in errors.",
      "Entries are saved one by one, so a failed entry does not undo the others. An errors entry with itemId means that the item exists, but its stage details or photo failed.",
      "Check the plan with dryRun first when the data comes from an import.",
      "Use homebox_create_item for a single new item.",
    ],
    input: {
      ...tools.collection,
      items: z.array(z.strictObject({
        ...newItemFields(tools),
        // No defaults here: a default would override the value given for the whole call.
        createMissingTags: z.boolean().optional().describe("Overrides createMissingTags of the call."),
        createMissingLocation: z.boolean().optional().describe("Overrides createMissingLocation of the call."),
      })).min(1).describe("Items to create or update."),
      locationId: z.string().min(1).optional().describe("Location ID for entries without their own location."),
      locationName: z.string().min(1).optional().describe("Location name or path for entries without their own location."),
      createMissingTags: z.boolean().optional().describe("Create the tags in labels that do not exist. Default false: they are skipped and listed in warnings."),
      createMissingLocation: z.boolean().optional().describe("Create the locations that do not exist. Default true."),
      tagMode: z.enum(["merge", "replace"]).optional().describe("merge (default) adds the labels to the tags of a matched item. replace sets exactly the tags of the entry: an empty labels list removes all tags. The tags are kept when the entry has no labels and no tagIds, or when none of its labels exists."),
      dedupeBy: z.array(z.enum(["externalAssetId", "orderId", "name"])).min(1).optional().describe("Keys that may match an existing item. Default all three."),
      dryRun: z.boolean().optional().describe("Only return the plan and change nothing. Default false."),
    },
    output: bulkUpsertOutput,
    hints: EDITS,
    run: (args) => upsertItemsBulk(tools.homebox, tools.token(args), args),
    done: bulkMessage,
  });

  tools.add("list_custom_fields", {
    title: "List Custom Fields",
    description: [
      "List the names of the custom fields used in a collection, or the values of one field. The result is a plain list with every name or value once; an unknown field gives an empty list.",
      "Use it to get the exact name and value for the fields filter of homebox_list_items, or to keep names consistent before writing customFields.",
      "Custom fields of one item come from homebox_get_item.",
    ],
    input: { ...tools.collection, field: z.string().min(1).optional().describe("Exact field name. Returns the values in use of this field instead of the field names.") },
    output: arrayDataOutput,
    hints: READS,
    run: (args) => args.field === undefined
      ? tools.homebox.listEntityFieldNames(tools.token(args))
      : tools.homebox.listEntityFieldValues(tools.token(args), args.field),
    done: "Custom fields returned",
  });

  tools.add("get_item_path", {
    title: "Get Item Path",
    description: [
      "Get the chain of parents of an item or a location, from the top location down to the item itself. Every entry has an ID and a name.",
      "homebox_get_item returns only the direct parent.",
    ],
    input: { ...tools.collection, itemId: id("Item or location") },
    hints: READS,
    run: (args) => tools.homebox.getEntityPath(tools.token(args), args.itemId),
    done: "Item path returned",
  });

  tools.add("duplicate_item", {
    title: "Duplicate Item",
    description: [
      "Create a copy of one item with a new asset ID and the name prefix \"Copy of \". The serial number and purchase details are copied too, so correct them afterwards.",
      "Attachments, custom fields and maintenance entries are copied only on request.",
      "Use homebox_create_item for an item that shares only a few details.",
    ],
    input: {
      ...tools.collection,
      itemId: z.string().min(1).describe("ID of the item to copy."),
      copyAttachments: z.boolean().optional().describe("Copy the attachments. Default false."),
      copyCustomFields: z.boolean().optional().describe("Copy the custom fields. Default false."),
      copyMaintenance: z.boolean().optional().describe("Copy the maintenance entries. Default false."),
      copyPrefix: z.string().optional().describe("Text before the name. Default \"Copy of \"."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, itemId: source, ...options }) => tools.homebox.duplicateEntity(tools.token({ sessionKey, token }), source, options),
    done: "Item duplicated",
  });

  tools.add("search_from_barcode", {
    title: "Search From Barcode",
    description: [
      "Look up a product by its EAN or UPC barcode in public product databases. Returns name, manufacturer, model and image address to fill in a new item. Saves nothing.",
      "The Homebox server sends the barcode to these external services, and the result can be empty or wrong.",
      "It does not search the inventory; use homebox_list_items for that.",
    ],
    input: { ...tools.auth, barcode: z.string().min(1).max(80).describe("Digits of the EAN or UPC code.") },
    hints: READS,
    run: (args) => tools.homebox.searchFromBarcode(tools.token(args), args.barcode),
    done: "Barcode search results returned",
  });
}

function registerLocationTools(tools: ToolRegistrar): void {
  tools.add("list_locations", {
    title: "List Locations",
    description: [
      "List the locations of a collection as a flat list sorted by name, each with ID, name, description and tags. Filters are combined with AND, and every match is returned unless pageSize is set.",
      "Use homebox_list_location_tree to see how they are nested.",
      "To get the ID for a known path such as Garage/Shelf, use homebox_resolve_location.",
      "The items in a location come from homebox_list_items with parentIds.",
    ],
    input: {
      ...tools.collection,
      q: z.string().optional().describe("Text to find, for example in names and descriptions. Every word must match; put an exact phrase in double quotes."),
      parentIds: z.array(z.string().min(1)).optional().describe("Location IDs. Returns only their direct sub-locations."),
      tags: z.array(z.string().min(1)).optional().describe("Tag IDs. A location with any of them matches."),
      includeArchived: z.boolean().optional().describe("Also return archived locations. Default false."),
      page: z.number().int().positive().optional().describe("Page number from 1. Needs pageSize."),
      pageSize: pageSize.optional().describe("Entries per page, at most 500. The result has the total count."),
    },
    hints: READS,
    run: ({ sessionKey, token, ...filters }) => {
      checkPaging(filters);
      return tools.homebox.listLocations(tools.token({ sessionKey, token }), filters);
    },
    done: "Locations returned",
  });

  tools.add("create_location", {
    title: "Create Location",
    description: [
      "Create one location. It does not check whether the name exists.",
      "Look at homebox_list_locations first to avoid a second location with the same name.",
      "To create a whole path like Garage/Shelf and reuse the parts that exist, use homebox_resolve_location with createMissing.",
      "A location for a new item can also be created by locationName of homebox_create_item.",
    ],
    input: {
      ...tools.collection,
      name: z.string().min(1).max(255).describe("Location name."),
      description: z.string().optional().describe("Description of the location."),
      parentId: z.string().min(1).optional().describe("ID of the location that contains the new one. Omit for a top location."),
      tagIds: z.array(z.string().min(1)).optional().describe("Tag IDs."),
      entityTypeId: z.string().min(1).optional().describe("ID of an entity type for locations. Default: the oldest location type of the collection."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, ...location }) => tools.homebox.createLocation(tools.token({ sessionKey, token }), location),
    done: "Location created",
  });

  tools.add("update_location", {
    title: "Update Location",
    description: [
      "Rename, describe, tag or move one location. Fields that are not given keep their value, and the contents move with the location.",
      "Use homebox_update_item with the location ID for its other fields, such as custom fields.",
    ],
    input: {
      ...tools.collection,
      locationId: id("Location"),
      name: z.string().min(1).max(255).optional().describe("New name."),
      description: z.string().optional().describe("New description. An empty string clears it."),
      notes: z.string().optional().describe("New notes. An empty string clears them."),
      parentId: z.string().min(1).nullable().optional().describe("ID of the new parent location. null makes it a top location."),
      tagIds: z.array(z.string().min(1)).optional().describe("Tag IDs. They replace all tags of the location."),
      entityTypeId: z.string().min(1).optional().describe("ID of another entity type for locations."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, locationId, ...changes }) =>
      tools.homebox.updateItem(tools.token({ sessionKey, token }), locationId, someChange(changes)),
    done: "Location updated",
  });

  tools.add("delete_location", {
    title: "Delete Location",
    description: [
      "Permanently delete one location. Its direct sub-locations and items are kept, but lose their parent.",
      "Move them first with homebox_update_item or homebox_update_location when they should stay in another location.",
    ],
    input: { ...tools.collection, locationId: id("Location") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteEntity(tools.token(args), args.locationId),
    done: "Location deleted",
  });

  tools.add("resolve_location", {
    title: "Resolve Location",
    description: [
      "Find the ID of a location by its name or path, such as Garage/Shelf.",
      !tools.readOnly && "With createMissing it also creates the missing parts of the path and reuses the existing ones.",
      "A location that is not found is not an error: the result then has unresolved and no locationId.",
      "Use homebox_list_locations to browse all locations.",
    ],
    input: {
      ...tools.collection,
      locationName: z.string().min(1).describe("Location name or a path separated with /."),
      parentId: z.string().min(1).optional().describe("ID of the location in which the search starts."),
      ...tools.when(!tools.readOnly, {
        createMissing: z.boolean().optional().describe("Create the parts that do not exist. Default false."),
        dryRun: z.boolean().optional().describe("With createMissing, only return what would be created. Default false."),
      }),
    },
    output: locationResolutionOutput,
    hints: tools.readOnly ? READS : EDITS,
    run: ({ sessionKey, token, ...input }) =>
      findOrCreateLocation(tools.homebox, tools.token({ sessionKey, token }), { ...input, createMissing: input.createMissing ?? false }),
    done: "Location resolution completed",
  });

  tools.add("list_location_tree", {
    title: "List Location Tree",
    description: [
      "Get the locations of a collection as a nested tree, optionally with the items in them. Every node has ID, name, type (location or item) and children.",
      "Use homebox_list_locations when the nesting does not matter.",
    ],
    input: { ...tools.collection, withItems: z.boolean().optional().describe("Add the items to the tree. Items without a location are left out, and the result can be large. Default false.") },
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listEntitiesTree(tools.token(args), args.withItems),
    done: "Location tree returned",
  });
}

function registerTagTools(tools: ToolRegistrar): void {
  tools.add("list_tags", {
    title: "List Tags",
    description: [
      "List all tags of a collection, sorted by name and without paging, each with ID, name, description, color, icon and parent tag.",
      "To turn tag names into IDs, use homebox_resolve_tags.",
      "To find the items with a tag, pass its ID to homebox_list_items.",
    ],
    input: tools.collection,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listTags(tools.token(args)),
    done: "Tags returned",
  });

  tools.add("resolve_tags", {
    title: "Resolve Tags",
    description: [
      "Turn tag names into tag IDs. An exact match wins over one with different letter case.",
      !tools.readOnly && "With createMissing it is also the way to create tags.",
      "Names without a tag are listed in unresolved.",
      "Not needed before homebox_create_item and homebox_upsert_items_bulk, which accept names in labels.",
    ],
    input: {
      ...tools.collection,
      labels: z.array(z.string().min(1)).min(1).describe("Tag names. Repeated names are used once."),
      ...tools.when(!tools.readOnly, {
        createMissing: z.boolean().optional().describe("Create the tags that do not exist. Default false."),
        dryRun: z.boolean().optional().describe("With createMissing, only return what would be created. Default false."),
      }),
    },
    output: tagResolutionOutput,
    hints: tools.readOnly ? READS : EDITS,
    run: ({ sessionKey, token, ...input }) => resolveTags(tools.homebox, tools.token({ sessionKey, token }), input),
    done: "Tag resolution completed",
  });

  tools.add("update_tag", {
    title: "Update Tag",
    description: [
      "Rename one tag or change its description, color, icon or parent. Fields that are not given keep their value, and items keep the tag.",
      "To change which tags an item has, use homebox_update_item.",
    ],
    input: {
      ...tools.collection,
      tagId: id("Tag"),
      name: z.string().min(1).max(255).optional().describe("New name."),
      description: z.string().optional().describe("New description. An empty string clears it."),
      color: z.string().optional().describe("Color as #rrggbb. An empty string clears it."),
      icon: z.string().optional().describe("Icon name as Homebox stores it. An empty string clears it."),
      parentId: z.string().min(1).nullable().optional().describe("ID of the parent tag. null makes it a top tag."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, tagId, ...changes }) =>
      tools.homebox.updateTag(tools.token({ sessionKey, token }), tagId, someChange(changes)),
    done: "Tag updated",
  });

  tools.add("delete_tag", {
    title: "Delete Tag",
    description: [
      "Permanently delete one tag. Items are kept without this tag, and its child tags become top tags.",
      "To take the tag off a single item, use homebox_update_item.",
    ],
    input: { ...tools.collection, tagId: id("Tag") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteTag(tools.token(args), args.tagId),
    done: "Tag deleted",
  });
}

function registerAttachmentTools(tools: ToolRegistrar): void {
  tools.add("list_attachments", {
    title: "List Attachments",
    description: [
      "List the attachments of one item or location: ID, title, type, MIME type and whether it is the primary photo.",
      "homebox_get_item returns the same list together with the item.",
      "Use homebox_download_attachment for the content.",
    ],
    input: { ...tools.collection, itemId: id("Item or location") },
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listEntityAttachments(tools.token(args), args.itemId),
    done: "Attachments returned",
  });

  tools.add("upload_attachment", {
    title: "Upload Attachment",
    description: [
      "Add a file, such as a receipt, manual or an extra photo, to one item or location. Every call adds a new attachment, even when the same file exists.",
      "Use homebox_set_primary_photo for the main photo.",
      "Use homebox_create_external_attachment to save only a link.",
    ],
    input: {
      ...tools.collection,
      itemId: id("Item or location"),
      ...fileInput,
      type: attachmentType.optional().describe("Default photo for an image, otherwise attachment."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, itemId: entityId, ...file }) =>
      tools.homebox.uploadEntityAttachment({ token: tools.token({ sessionKey, token }), entityId, ...file }),
    done: "Attachment uploaded",
  });

  tools.add("download_attachment", {
    title: "Download Attachment",
    description: [
      "Get the content of one attachment. An image is returned as an image, any other file as base64, with text when it is a text file.",
      tools.allowLocalWrites && "With saveTo or saveDirectory the file is saved on the MCP server instead, which keeps a large file out of the conversation. Existing files are never overwritten.",
      "Attachment IDs come from homebox_get_item.",
      tools.allowExternalUrls
        ? "For an external link it returns the content of the linked address."
        : "The content of an external link is not available, because external URLs are switched off on this server.",
    ],
    input: {
      ...tools.collection,
      itemId: id("Item or location"),
      attachmentId,
      ...tools.when(tools.allowLocalWrites, {
        saveTo: z.string().min(1).optional().describe("Save inside HOMEBOX_MCP_LOCAL_FILE_ROOT at this relative or absolute file path. Fails if the file exists."),
        saveDirectory: z.string().min(1).optional().describe("Save into this directory inside HOMEBOX_MCP_LOCAL_FILE_ROOT with a unique file name."),
        fileName: z.string().min(1).optional().describe("Preferred file name for saveDirectory. A missing extension comes from the content type."),
      }),
    },
    output: { ...downloadedFileOutput, itemId: z.string(), attachmentId: z.string() },
    hints: tools.allowLocalWrites ? ADDS : READS,
    run: async ({ saveTo, saveDirectory, fileName, ...args }) => {
      if (fileName && !saveDirectory) throw new HomeboxMcpError("validation", "fileName works only with saveDirectory. With saveTo, put the file name into the path.");
      return saveTo || saveDirectory
        ? tools.homebox.downloadEntityAttachmentToFile(tools.token(args), args.itemId, args.attachmentId, { saveTo, saveDirectory, fileName })
        : tools.homebox.downloadEntityAttachment(tools.token(args), args.itemId, args.attachmentId);
    },
    done: "Attachment downloaded",
  });

  tools.add("delete_attachment", {
    title: "Delete Attachment",
    description: [
      "Permanently delete one attachment of an item or location. This cannot be undone.",
      "To remove a replaced photo, set the new one with homebox_set_primary_photo first, then delete the ID from previousPrimaryAttachmentIds.",
      "Use homebox_cleanup_duplicate_photos to remove identical photos.",
    ],
    input: { ...tools.collection, itemId: id("Item or location"), attachmentId },
    hints: EDITS,
    run: (args) => tools.homebox.deleteEntityAttachment(tools.token(args), args.itemId, args.attachmentId),
    done: "Attachment deleted",
  });

  tools.add("set_primary_photo", {
    title: "Set Primary Photo",
    description: [
      "Set the main photo of an item, from which Homebox also makes the thumbnail. Give exactly one source: attachmentId for a photo that is already attached, or a new image.",
      "A new image is compared with the photos of the item, and an identical one is reused instead of being uploaded again, so a retry is safe. A HEIC photo is converted to JPEG.",
      "The previous main photo stays attached.",
      "To replace it, delete the ID from previousPrimaryAttachmentIds with homebox_delete_attachment.",
      "Use homebox_upload_attachment for additional photos and other files.",
    ],
    input: {
      ...tools.collection,
      itemId: id("Item or location"),
      attachmentId: z.string().min(1).optional().describe("ID of a photo that is already attached to the item."),
      ...tools.when(tools.allowExternalUrls, {
        imageUrl: z.string().url().optional().describe("Public address of the image file itself (JPEG, PNG or WebP), not of a product page."),
      }),
      ...fileInput,
    },
    output: primaryPhotoOutput,
    hints: EDITS,
    run: ({ sessionKey, token, ...input }) => setPrimaryPhoto(tools.homebox, tools.token({ sessionKey, token }), input),
    done: (result) => result.reused ? "The item already had this photo; it is the primary photo now" : "Primary photo uploaded",
  });

  tools.add("create_external_attachment", {
    title: "Create External Attachment",
    description: [
      "Attach a web link, such as an online manual, to one item or location. Homebox stores only the address and the title, not the file.",
      "homebox_download_attachment later fetches the linked address.",
      "Use homebox_upload_attachment to store the file itself.",
    ],
    input: {
      ...tools.collection,
      itemId: id("Item or location"),
      url: z.string().url().refine((url) => /^https?:/i.test(url), "url must start with http:// or https://").describe("Address to open, http or https."),
      title: z.string().min(1).optional().describe("Shown title. Default: the address."),
      type: attachmentType.optional().describe("Default attachment."),
    },
    hints: ADDS,
    run: ({ url, title, type, ...args }) =>
      tools.homebox.createExternalEntityAttachment(tools.token(args), args.itemId, { source_type: "link", external_id: url, title, attachment_type: type }),
    done: "External attachment created",
  });

  tools.add("update_attachment", {
    title: "Update Attachment",
    description: [
      "Change the title or type of one attachment. Values that are not given stay the same, and the file itself cannot be changed.",
      "Use homebox_set_primary_photo to change the main photo.",
    ],
    input: {
      ...tools.collection,
      itemId: id("Item or location"),
      attachmentId,
      title: z.string().min(1).optional().describe("New title."),
      type: attachmentType.optional().describe("New type."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, itemId: entityId, attachmentId: attachment, ...changes }) =>
      tools.homebox.updateEntityAttachment(tools.token({ sessionKey, token }), entityId, attachment, someChange(changes)),
    done: "Attachment updated",
  });

  tools.add("cleanup_duplicate_photos", {
    title: "Cleanup Duplicate Photos",
    description: [
      "Permanently delete identical photos of one item and keep one of each. Only photos with the same title, MIME type and content are removed; a photo that cannot be compared is kept.",
      "Use homebox_delete_attachment to remove one chosen photo.",
    ],
    input: {
      ...tools.collection,
      itemId: id("Item or location"),
      keepPrimary: z.boolean().optional().describe("Keep the primary photo of a group of duplicates. Default true."),
    },
    output: cleanupDuplicatePhotosOutput,
    hints: EDITS,
    run: (args) => cleanupDuplicatePhotos(tools.homebox, tools.token(args), { itemId: args.itemId, keepPrimary: args.keepPrimary ?? true }),
    done: ({ failedAttachmentIds }) => failedAttachmentIds.length > 0
      ? `Duplicate photo cleanup finished with errors: ${failedAttachmentIds.length} duplicate(s) could not be deleted and are still attached. See warnings in the structured result`
      : "Duplicate photo cleanup completed",
  });
}

function registerMaintenanceTools(tools: ToolRegistrar): void {
  tools.add("list_maintenance", {
    title: "List Maintenance",
    description: [
      "List maintenance entries of the whole collection or of one item, each with ID, name, description, scheduled and completed date, cost and the item. All matching entries are returned at once; for the whole collection the earliest scheduled date comes first.",
      "Use status scheduled to see what is still to be done. An empty date means that none is set.",
      "homebox_get_item does not show these entries.",
      "To change an entry or mark it as done, pass its ID to homebox_update_maintenance_entry.",
    ],
    input: {
      ...tools.collection,
      itemId: z.string().min(1).optional().describe("Item ID. Omit for all items of the collection."),
      status: maintenanceStatus.optional().describe("scheduled returns entries that are not done, completed those that are done. Default both."),
    },
    output: arrayDataOutput,
    hints: READS,
    run: (args) => args.itemId === undefined
      ? tools.homebox.listMaintenance(tools.token(args), args.status)
      : tools.homebox.listEntityMaintenance(tools.token(args), args.itemId, args.status ?? "both"),
    done: "Maintenance entries returned",
  });

  tools.add("create_maintenance_entry", {
    title: "Create Maintenance Entry",
    description: [
      "Add a planned or finished maintenance entry, such as a service or a repair, to one item. Give scheduledDate for a plan, completedDate for finished work, or both; one of them is required.",
      "Every call adds an entry. Use homebox_update_maintenance_entry to mark a planned entry as done instead of adding a second one.",
    ],
    input: {
      ...tools.collection,
      itemId,
      name: z.string().min(1).describe("Short name of the work."),
      description: z.string().optional().describe("Details of the work."),
      scheduledDate: day.optional().describe("Planned day, YYYY-MM-DD."),
      completedDate: day.optional().describe("Day when it was done, YYYY-MM-DD."),
      cost: z.number().nonnegative().optional().describe("Cost in the currency of the collection. Default 0."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, itemId: entityId, ...entry }) => {
      if (!entry.scheduledDate && !entry.completedDate) throw new HomeboxMcpError("validation", "Provide scheduledDate, completedDate or both.");
      return tools.homebox.createEntityMaintenance(tools.token({ sessionKey, token }), entityId, entry);
    },
    done: "Maintenance entry created",
  });

  tools.add("update_maintenance_entry", {
    title: "Update Maintenance Entry",
    description: [
      "Change one maintenance entry, for example set completedDate when the work is done. Fields that are not given keep their value, and at least one of the two dates must remain.",
      "Entry IDs come from homebox_list_maintenance.",
      "For the next service, add a new entry with homebox_create_maintenance_entry, so that the finished one stays in the history.",
    ],
    input: {
      ...tools.collection,
      maintenanceId: id("Maintenance entry"),
      name: z.string().min(1).optional().describe("New name."),
      description: z.string().optional().describe("New description. An empty string clears it."),
      scheduledDate: day.nullable().optional().describe("Planned day, YYYY-MM-DD. null removes it."),
      completedDate: day.nullable().optional().describe("Day when it was done, YYYY-MM-DD. null opens the entry again."),
      cost: z.number().nonnegative().optional().describe("Cost in the currency of the collection."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, maintenanceId, ...changes }) =>
      tools.homebox.updateMaintenanceEntry(tools.token({ sessionKey, token }), maintenanceId, someChange(changes)),
    done: "Maintenance entry updated",
  });

  tools.add("delete_maintenance_entry", {
    title: "Delete Maintenance Entry",
    description: [
      "Permanently delete one maintenance entry. The item is not changed.",
      "To mark work as done, set completedDate with homebox_update_maintenance_entry instead.",
    ],
    input: { ...tools.collection, maintenanceId: id("Maintenance entry") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteMaintenanceEntry(tools.token(args), args.maintenanceId),
    done: "Maintenance entry deleted",
  });
}

function registerReportTools(tools: ToolRegistrar): void {
  tools.add("get_statistics", {
    title: "Get Statistics",
    description: [
      "Get counts and purchase values of a collection, for example the value of the whole inventory or of each location. The values are in the currency of the collection. location and tag return a list of ID, name and total; purchase_price returns valueAtStart, valueAtEnd and one entry for each item added in between.",
      "For the list of items behind a number, use homebox_list_items.",
      "No statistic uses the date when an item was bought; homebox_export_inventory_csv contains it.",
    ],
    input: {
      ...tools.collection,
      by: z.enum(["total", "location", "tag", "purchase_price"]).optional().describe(
        "total (default): number of items, items with a warranty, locations, tags and users, and the sum of price times quantity. Archived items do not count. "
        + "location: sum of the prices of the items directly in each location. tag: sum of the prices for each tag. Both ignore the quantity and include archived items. "
        + "purchase_price: how the sum of the prices grew between start and end, by the day when an item was added to Homebox, not when it was bought.",
      ),
      start: day.optional().describe("Only for purchase_price: first day, YYYY-MM-DD. Default one month ago."),
      end: day.optional().describe("Only for purchase_price: the day after the last one to count, YYYY-MM-DD, so give tomorrow to include today. Default today."),
    },
    hints: READS,
    run: ({ by = "total", start, end, ...args }) => {
      const token = tools.token(args);
      if (by !== "purchase_price" && (start || end)) throw new HomeboxMcpError("validation", "start and end work only with by=purchase_price.");
      if (by === "location") return tools.homebox.locationStatistics(token);
      if (by === "tag") return tools.homebox.tagStatistics(token);
      if (by === "purchase_price") return tools.homebox.purchasePriceStatistics(token, start, end);
      return tools.homebox.totalStatistics(token);
    },
    done: "Statistics returned",
  });

  tools.add("export_inventory_csv", {
    title: "Export Inventory CSV",
    description: [
      "Export the whole collection as a CSV file, returned as text and as base64. report=items has all fields and custom fields and can be imported again. report=bill_of_materials is a short parts list with quantities and prices. A file above the download limit of the MCP server gives an error.",
      "homebox_import_inventory_csv reads the items report.",
      "To answer a question about some items, use homebox_list_items, because the export can be large.",
    ],
    input: { ...tools.collection, report: z.enum(["items", "bill_of_materials"]).optional().describe("Default items.") },
    output: downloadedFileOutput,
    hints: READS,
    run: (args) => args.report === "bill_of_materials"
      ? tools.homebox.billOfMaterials(tools.token(args))
      : tools.homebox.exportEntities(tools.token(args)),
    done: "Inventory exported",
  });

  tools.add("import_inventory_csv", {
    title: "Import Inventory CSV",
    description: [
      "Import items from a CSV file in the Homebox format, with columns such as HB.import_ref, HB.name, HB.location, HB.tags and HB.quantity. Missing tags and locations are created.",
      "A row whose HB.import_ref exists replaces that whole item: tags, custom fields and values without a column in the file are cleared. Other rows create items. There is no preview and no undo.",
      "To change existing items, start from the complete file of homebox_export_inventory_csv.",
      "To change only some fields, or for data in another format, use homebox_upsert_items_bulk, which has dryRun and reports each entry.",
    ],
    input: {
      ...tools.collection,
      fileName: z.string().min(1).describe("File name, for example items.csv."),
      base64: z.string().min(1).describe("Base64 content of the CSV file."),
    },
    hints: ADDS,
    run: ({ fileName, base64, ...args }) => tools.homebox.importEntities({ token: tools.token(args), fileName, base64, contentType: "text/csv" }),
    done: "Inventory imported",
  });
}

/** Homebox ignores page without pageSize and returns every match, which would look like one page. */
function checkPaging(filters: { page?: number; pageSize?: number }): void {
  if (filters.page !== undefined && filters.pageSize === undefined) {
    throw new HomeboxMcpError("validation", "page needs pageSize. Without pageSize every match is returned at once.");
  }
}

const fileInput = {
  fileName: z.string().min(1).optional().describe("File name with extension. Required with base64. Default: the name of filePath."),
  base64: z.string().min(1).optional().describe("Base64 content of the file. Use either base64 or filePath."),
  filePath: z.string().min(1).optional().describe("Path of a file inside HOMEBOX_MCP_LOCAL_FILE_ROOT on the MCP server. Better than base64 for a large file, because the content stays out of the conversation."),
  contentType: z.string().min(1).optional().describe("MIME type, for example image/jpeg."),
};

/** Fields that create and update have in common. `text` decides whether an empty string is allowed. */
function itemFields(text: () => z.ZodString) {
  return {
    description: text().optional().describe("Short description."),
    quantity: z.number().nonnegative().optional().describe("Quantity. Fractions are allowed."),
    insured: z.boolean().optional().describe("Whether the item is insured."),
    archived: z.boolean().optional().describe("Archived items are hidden from lists by default."),
    assetId: z.string().min(1).optional().describe("Homebox asset ID, for example 000-042. Homebox assigns it automatically, so do not put order numbers here."),
    manufacturer: text().optional().describe("Manufacturer / Producent."),
    modelNumber: text().optional().describe("Model."),
    serialNumber: text().optional().describe("Serial number / Numer seryjny."),
    notes: text().optional().describe("Notes / Notatki."),
    purchaseTime: text().optional().describe("Purchase date / Data zakupu, YYYY-MM-DD."),
    purchaseDate: text().optional().describe("Same as purchaseTime."),
    purchaseFrom: text().optional().describe("Purchased from / Zakupiono od."),
    purchasePrice: z.number().nonnegative().optional().describe("Purchase price / Cena zakupu."),
    lifetimeWarranty: z.boolean().optional().describe("Whether the warranty never ends."),
    warrantyExpires: text().optional().describe("Last day of the warranty, YYYY-MM-DD."),
    warrantyDetails: text().optional().describe("Warranty details."),
    soldTime: text().optional().describe("Sold date / Data sprzedaży, YYYY-MM-DD."),
    soldDate: text().optional().describe("Same as soldTime."),
    soldTo: text().optional().describe("Buyer."),
    soldPrice: z.number().nonnegative().optional().describe("Sale price."),
    soldNotes: text().optional().describe("Notes about the sale."),
  };
}

function newItemFields(tools: ToolRegistrar) {
  return {
    name: z.string().min(1).describe("Item name."),
    ...itemFields(() => z.string().min(1)),
    entityTypeId: z.string().min(1).optional().describe(tools.text("Entity type ID. Default: the default item type.", "homebox_list_entity_types returns them.")),
    labels: z.array(z.string().min(1)).optional().describe("Tags / Tagi by name."),
    tagIds: z.array(z.string().min(1)).optional().describe("Tags by ID, in addition to labels."),
    locationName: z.string().min(1).optional().describe("Location / Lokalizacja by name or path, such as Garage/Shelf."),
    locationId: z.string().min(1).optional().describe("Location by ID. Used instead of locationName."),
    parentId: z.string().min(1).optional().describe("ID of another item that contains this one. The location is then saved as the place where the item is kept."),
    customFields: z.record(z.string(), workflowFieldValue).optional().describe("Custom fields as name and value. Values are stored as text."),
    externalSource: z.string().min(1).optional().describe("Shop or system the data comes from. Stored in the custom field External Source."),
    externalAssetId: z.string().min(1).optional().describe("ID of the item in that system. Stored in the custom field External Asset ID."),
    orderId: z.string().min(1).optional().describe("Order number. Stored in the custom field Order ID."),
    sourceUrls: z.array(z.string().url()).optional().describe("Product pages. Stored in the custom field Source URL."),
    ...tools.when(tools.allowExternalUrls, {
      photoUrl: z.string().url().optional().describe("Public address of an image file (JPEG, PNG or WebP), not of a product page. Put product pages in sourceUrls."),
      photoFileName: z.string().min(1).optional().describe("File name for the photo."),
      photoContentType: z.string().min(1).optional().describe("MIME type of the photo when its server does not send one."),
      photoIsPrimary: z.boolean().optional().describe("false adds the photo without making it the main one. Homebox always makes the first photo the main one. Default true."),
    }),
  };
}

function editedItemFields(tools: ToolRegistrar) {
  return {
    name: z.string().min(1).optional().describe("Item name."),
    ...itemFields(() => z.string()),
    entityTypeId: z.string().min(1).optional().describe(tools.text("Entity type ID.", "homebox_list_entity_types returns them.")),
    parentId: z.string().min(1).nullable().optional().describe("Moves the item: ID of its new location (Location / Lokalizacja) or of the item that contains it. null takes it out."),
    locationId: z.string().min(1).nullable().optional().describe("Only for an item inside another item: ID of the location where it is kept. null removes it. Use parentId to move an item."),
    tagIds: z.array(z.string().min(1)).optional().describe(tools.text("Tags / Tagi by ID. They replace all tags, so include the ones to keep.", "homebox_resolve_tags returns the IDs for names.")),
    customFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe("Custom fields as name and value. null removes the field; fields that are not named stay."),
    syncChildEntityLocations: z.boolean().optional().describe("Move the items inside this item to the same location too."),
  };
}

function createItemMessage(tools: ToolRegistrar, result: CreateItemFullResult): string {
  const warnings = result.warnings?.join(" ");
  if (!result.errors?.length) return warnings ? `Item workflow completed with warnings (${warnings})` : "Item workflow completed";
  const failures = result.errors.map(({ stage, error }) => `${stage}: ${error.message}`).join("; ");
  const finish = tools.text("Finish it with homebox_update_item or homebox_set_primary_photo") || "Finish that item instead";
  return `Item ${result.itemId} was created but is incomplete (${failures}). Do not create it again. ${finish}`;
}

function bulkMessage(result: BulkUpsertResult): string {
  const label = "Bulk item upsert";
  const warned = [...result.created, ...result.updated].filter((entry) => (entry as { warnings?: unknown }).warnings).length;
  const warningText = warned > 0 ? `. ${warned} item(s) have warnings, for example tags or locations that were not found` : "";
  if (result.errors.length === 0) return `${label} completed${warningText}`;
  return `${label} finished with errors: ${result.errors.length} error(s), ${result.created.length} created, ${result.updated.length} updated. See errors in the structured result${warningText}`;
}
