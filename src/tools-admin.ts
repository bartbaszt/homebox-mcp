// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { z } from "zod";

import { ADDS, EDITS, READS, type ToolRegistrar, arrayDataOutput, downloadedFileOutput, someChange } from "./tool-registrar.js";

const id = (what: string) => z.string().min(1).describe(`${what} ID.`);
const dateTime = z.string().datetime({ offset: true, message: "Use a date and time such as 2026-12-31T23:59:59Z." });
const password = z.string().min(1);
const customFields = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));
const queryValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.union([z.string(), z.number(), z.boolean()]))]);

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const OWNER_ONLY = "Only an owner of the collection may do this; other members get a 403 error.";

const publicSessionOutput = {
  sessionKey: z.string(),
  username: z.string().optional(),
  expiresAt: z.string().optional(),
  hasAttachmentToken: z.boolean(),
  createdAt: z.string(),
  refreshedAt: z.string().optional(),
};

export function registerAdminTools(tools: ToolRegistrar): void {
  registerSessionTools(tools);
  registerServerTools(tools);
  registerCollectionTools(tools);
  registerMemberTools(tools);
  registerBackupTools(tools);
  registerEntityTypeTools(tools);
  registerTemplateTools(tools);
  registerActionTools(tools);
  registerNotifierTools(tools);
  registerAccountTools(tools);
  registerLabelTools(tools);
  registerApiRequestTool(tools);
}

function registerSessionTools(tools: ToolRegistrar): void {
  tools.add("login", {
    title: "Login To Homebox",
    description: [
      "Sign in to Homebox with a user name and a password. Returns a sessionKey to pass to every other tool. Not needed when the other tools already work without a sessionKey.",
      "The password is not stored. The session is kept only in the memory of the MCP server and ends when the server restarts.",
      "Use homebox_register_token when the user has an API key instead of a password.",
    ],
    input: {
      username: z.string().min(1).describe("Homebox username or email."),
      password: password.describe("Homebox password. Never stored."),
      stayLoggedIn: z.boolean().optional().describe("Ask Homebox for a token that is valid longer. Default true."),
    },
    output: publicSessionOutput,
    hints: ADDS,
    run: async (args) => {
      tools.ensureSessionToolsAllowed();
      const login = await tools.homebox.login(args.username, args.password, args.stayLoggedIn ?? true);
      const ownerId = await tools.homebox.getUserId(login.token).catch(async (error: unknown) => {
        await tools.homebox.logout(login.token).catch(() => undefined);
        throw error;
      });
      return tools.sessions.set({ token: login.token, username: args.username, ownerId, expiresAt: login.expiresAt, attachmentToken: login.attachmentToken });
    },
    done: "Login successful. Use sessionKey for later tools",
  });

  tools.add("logout", {
    title: "Logout Homebox Session",
    description: [
      "Forget one sessionKey on the MCP server, for example when the user has finished or another user takes over. Later calls with this key fail; other sessions are not affected. The Homebox token itself stays valid until it expires.",
      "To work again afterwards, sign in with homebox_login.",
      "Use homebox_revoke_token first to end the token on the Homebox server too.",
    ],
    input: { sessionKey: z.string().min(1).describe("Session key to forget.") },
    output: { removed: z.boolean().describe("false when the session did not exist.") },
    hints: { ...EDITS, openWorldHint: false },
    run: (args) => {
      tools.ensureSessionToolsAllowed();
      return { removed: tools.sessions.delete(args.sessionKey) };
    },
    done: "Session removed",
  });

  tools.add("register_token", {
    title: "Register Existing Homebox Token",
    description: [
      "Check an existing Homebox token or API key and return a sessionKey for it, so that the token does not have to be repeated in every call.",
      "Use homebox_login when the user has a password.",
    ],
    input: {
      token: z.string().min(1).describe("Homebox bearer token or API key (hb_...)."),
      username: z.string().min(1).optional().describe("Name to show for this session."),
      expiresAt: z.string().min(1).refine((value) => Number.isFinite(Date.parse(value)), "expiresAt must be a valid date").optional().describe("Date when the token expires, if known."),
    },
    output: publicSessionOutput,
    hints: ADDS,
    run: async (args) => {
      tools.ensureSessionToolsAllowed();
      const ownerId = await tools.homebox.getUserId(args.token);
      return tools.sessions.set({ token: args.token, username: args.username, expiresAt: args.expiresAt, ownerId });
    },
    done: "Token registered. Use sessionKey for later tools",
  });

  tools.add("refresh_session", {
    title: "Refresh Homebox Session",
    description: [
      "Get a new Homebox token for a session before the old one expires. The sessionKey stays the same.",
      "After the token has expired, use homebox_login again.",
    ],
    input: { sessionKey: z.string().min(1).describe("Session key to refresh.") },
    output: publicSessionOutput,
    hints: ADDS,
    run: async (args) => {
      tools.ensureSessionToolsAllowed();
      const session = tools.sessions.get(args.sessionKey);
      const refreshed = await tools.homebox.refresh(session.token);
      return tools.sessions.updateToken(args.sessionKey, refreshed.token, refreshed.expiresAt, refreshed.attachmentToken);
    },
    done: "Session refreshed",
  });
}

function registerServerTools(tools: ToolRegistrar): void {
  tools.add("status", {
    title: "Homebox Status",
    description: [
      "Check that the Homebox server answers, and get its version and enabled features. Needs no login, so it shows whether a failed call is a problem of the server or of the sign-in.",
      "To check the session itself, use homebox_get_user_self.",
    ],
    hints: READS,
    run: () => tools.homebox.status(),
    done: "Homebox status returned",
  });

  tools.add("list_currencies", {
    title: "List Currencies",
    description: [
      "List all currencies that Homebox knows, with code, name and symbol. The list is the same for every collection.",
      "The code can be set for a collection with homebox_update_collection.",
    ],
    input: tools.auth,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listCurrencies(tools.optionalToken(args)),
    done: "Currencies returned",
  });
}

function registerCollectionTools(tools: ToolRegistrar): void {
  tools.add("list_collections", {
    title: "List Collections",
    description: [
      "List all Homebox collections of the user with ID, name and currency. Homebox itself calls them groups. isDefault marks the collection that a call without collectionId works on.",
      "Pass the ID as collectionId to work in another collection. This call is not needed for work in the default one.",
    ],
    input: tools.auth,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listCollections(tools.token(args)),
    done: "Collections returned",
  });

  tools.add("create_collection", {
    title: "Create Collection",
    description: [
      "Create an empty inventory collection owned by the user. It has no locations and tags yet.",
      "The currency is set later with homebox_update_collection.",
      "Other people get access with homebox_create_collection_invitation.",
    ],
    input: { ...tools.auth, name: z.string().min(1).max(255).describe("Name of the collection.") },
    hints: ADDS,
    run: (args) => tools.homebox.createGroup(tools.token(args), { name: args.name }),
    done: "Collection created",
  });

  tools.add("update_collection", {
    title: "Update Collection",
    description: [
      "Rename a collection or change its currency. A new currency does not convert the prices.",
      OWNER_ONLY,
    ],
    input: {
      ...tools.collection,
      name: z.string().min(1).max(255).optional().describe("New name."),
      currency: z.string().min(1).optional().describe(tools.text("Currency code, for example EUR.", "homebox_list_currencies returns the codes.")),
    },
    hints: EDITS,
    run: ({ sessionKey, token, ...changes }) => tools.homebox.updateGroup(tools.token({ sessionKey, token }), someChange(changes)),
    done: "Collection updated",
  });

  tools.add("delete_collection", {
    title: "Delete Collection",
    description: [
      "Permanently delete a whole collection with all its items, locations, tags and attachments, for every member. Without collectionId the default collection is deleted, so always pass collectionId. Homebox refuses to delete the only collection of a user.",
      OWNER_ONLY,
      "Use homebox_start_collection_export first to keep a backup.",
    ],
    input: tools.collection,
    hints: EDITS,
    run: (args) => tools.homebox.deleteGroup(tools.token(args)),
    done: "Collection deleted",
  });
}

function registerMemberTools(tools: ToolRegistrar): void {
  tools.add("list_collection_members", {
    title: "List Collection Members",
    description: [
      "List all users who have access to a collection, the signed-in user included, with ID, name and email. It does not show who the owner is.",
      "Open invitations come from homebox_list_collection_invitations.",
    ],
    input: tools.collection,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listGroupMembers(tools.token(args)),
    done: "Collection members returned",
  });

  tools.add("remove_collection_member", {
    title: "Remove Collection Member",
    description: [
      "Take away the access of one user to a collection. The account of the user and the items stay.",
      OWNER_ONLY,
      "User IDs come from homebox_list_collection_members.",
    ],
    input: { ...tools.collection, userId: id("User") },
    hints: EDITS,
    run: (args) => tools.homebox.removeGroupMember(tools.token(args), args.userId),
    done: "Collection member removed",
  });

  tools.add("list_collection_invitations", {
    title: "List Collection Invitations",
    description: [
      "List the open invitations to a collection with ID, expiry date and remaining uses. The secret token is not included; Homebox shows it only when the invitation is created.",
      "People who already joined come from homebox_list_collection_members.",
    ],
    input: tools.collection,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listGroupInvitations(tools.token(args)),
    done: "Collection invitations returned",
  });

  tools.add("create_collection_invitation", {
    title: "Create Collection Invitation",
    description: [
      "Create an invitation token that lets other people join a collection. Everyone with the token can join, so treat it as a secret. Homebox does not send it to anyone.",
      OWNER_ONLY,
      "The invited person uses it with homebox_accept_collection_invitation.",
    ],
    input: {
      ...tools.collection,
      uses: z.number().int().min(1).max(100).describe("How many people may join with this token, from 1 to 100."),
      expiresAt: dateTime.optional().describe("Date and time when the token expires, for example 2026-12-31T23:59:59Z. Default one day from now."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, ...invitation }) => tools.homebox.createGroupInvitation(tools.token({ sessionKey, token }), invitation),
    done: "Collection invitation created",
  });

  tools.add("accept_collection_invitation", {
    title: "Accept Collection Invitation",
    description: [
      "Join a collection of another user with an invitation token, as a member without the rights of an owner. An expired or used-up token gives an error.",
      "The collection then appears in homebox_list_collections.",
      "To invite somebody, use homebox_create_collection_invitation.",
    ],
    input: { ...tools.auth, invitationToken: z.string().min(1).describe("Token of the invitation, not its ID.") },
    hints: ADDS,
    run: (args) => tools.homebox.acceptGroupInvitation(tools.token(args), args.invitationToken),
    done: "Collection invitation accepted",
  });

  tools.add("delete_collection_invitation", {
    title: "Delete Collection Invitation",
    description: [
      "Cancel an open invitation, so that its token no longer works. People who already joined stay members.",
      OWNER_ONLY,
      "Use homebox_remove_collection_member to take away access.",
    ],
    input: { ...tools.collection, invitationId: id("Invitation") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteGroupInvitation(tools.token(args), args.invitationId),
    done: "Collection invitation deleted",
  });
}

function registerBackupTools(tools: ToolRegistrar): void {
  tools.add("list_collection_exports", {
    title: "List Collection Exports",
    description: [
      "List all ZIP exports of a collection, the newest first, with ID, status, progress and size.",
      "Use it after homebox_start_collection_export to see when the file is ready.",
    ],
    input: tools.collection,
    hints: READS,
    run: (args) => tools.homebox.listGroupExports(tools.token(args)),
    done: "Collection exports returned",
  });

  tools.add("start_collection_export", {
    title: "Start Collection Export",
    description: [
      "Start a full backup of a collection as a ZIP file with items, locations, tags and attachments. Homebox prepares the file in the background, so the result has only the ID and the status of the job.",
      "Check the status with homebox_list_collection_exports.",
      "Then get the file with homebox_download_collection_export.",
      "For a table without attachments, use homebox_export_inventory_csv.",
    ],
    input: tools.collection,
    hints: ADDS,
    run: (args) => tools.homebox.startGroupExport(tools.token(args)),
    done: "Collection export started",
  });

  tools.add("download_collection_export", {
    title: "Download Collection Export",
    description: [
      "Get the ZIP file of a finished export as base64. A file above the download limit of the MCP server gives an error; download it in the Homebox web interface then.",
      "The status of an export comes from homebox_list_collection_exports.",
    ],
    input: { ...tools.collection, exportId: id("Export") },
    output: { ...downloadedFileOutput, exportId: z.string() },
    hints: READS,
    run: (args) => tools.homebox.downloadGroupExportArtifact(tools.token(args), args.exportId),
    done: "Collection export downloaded",
  });

  tools.add("delete_collection_export", {
    title: "Delete Collection Export",
    description: [
      "Permanently delete one export and its ZIP file from the Homebox server. The collection itself is not changed.",
      "Export IDs come from homebox_list_collection_exports.",
      "Save the file first with homebox_download_collection_export if it is still needed.",
    ],
    input: { ...tools.collection, exportId: id("Export") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteGroupExport(tools.token(args), args.exportId),
    done: "Collection export deleted",
  });

  tools.add("import_collection_zip", {
    title: "Import Collection ZIP",
    description: [
      "Restore the ZIP file of a collection export into an empty collection. Homebox rejects a collection that already has data.",
      "Create the target with homebox_create_collection and pass its ID as collectionId.",
      "For a CSV file, use homebox_import_inventory_csv.",
    ],
    input: {
      ...tools.collection,
      fileName: z.string().min(1).describe("File name, for example backup.zip."),
      base64: z.string().min(1).describe("Base64 content of the ZIP file."),
    },
    hints: ADDS,
    run: ({ fileName, base64, ...args }) => tools.homebox.importGroupZip({ token: tools.token(args), fileName, base64, contentType: "application/zip" }),
    done: "Collection import started",
  });
}

function registerEntityTypeTools(tools: ToolRegistrar): void {
  tools.add("list_entity_types", {
    title: "List Entity Types",
    description: [
      "List all entity types of a collection, for example Item and Location, sorted by name, with ID, icon and default template. isLocation tells whether entries of the type are locations.",
      "Use it to get the entityTypeId for homebox_create_item, which is needed only for a type other than the default one.",
      "Topics such as Electronics are usually tags; homebox_list_tags returns them.",
    ],
    input: tools.collection,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listEntityTypes(tools.token(args)),
    done: "Entity types returned",
  });

  tools.add("create_entity_type", {
    title: "Create Entity Type",
    description: [
      "Create a kind of item or location, for example Tool or Room.",
      "To group items by topic, use tags instead; homebox_resolve_tags creates them.",
    ],
    input: {
      ...tools.collection,
      name: z.string().min(1).max(255).describe("Name of the type."),
      isLocation: z.boolean().optional().describe("true for a type of locations. Default false."),
      icon: z.string().optional().describe("Icon name as Homebox stores it."),
      defaultTemplateId: z.string().min(1).optional().describe(tools.text("ID of the template that the Homebox web interface offers for this type.", "homebox_list_templates returns the IDs.")),
    },
    hints: ADDS,
    run: ({ sessionKey, token, ...type }) => tools.homebox.createEntityType(tools.token({ sessionKey, token }), { ...type, isLocation: type.isLocation ?? false }),
    done: "Entity type created",
  });

  tools.add("update_entity_type", {
    title: "Update Entity Type",
    description: [
      "Change one entity type. Fields that are not given keep their value. A change of isLocation affects every existing entry of the type: items become locations, or locations become items.",
      "Type IDs come from homebox_list_entity_types.",
      "To give an item another type, use homebox_update_item with entityTypeId.",
    ],
    input: {
      ...tools.collection,
      entityTypeId: id("Entity type"),
      name: z.string().min(1).max(255).optional().describe("New name."),
      isLocation: z.boolean().optional().describe("Whether entries of this type are locations. Changing it turns the existing items of the type into locations or back."),
      icon: z.string().optional().describe("Icon name as Homebox stores it. An empty string clears it."),
      defaultTemplateId: z.string().min(1).nullable().optional().describe("ID of the default template. null removes it."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, entityTypeId, ...changes }) =>
      tools.homebox.updateEntityType(tools.token({ sessionKey, token }), entityTypeId, someChange(changes)),
    done: "Entity type updated",
  });

  tools.add("delete_entity_type", {
    title: "Delete Entity Type",
    description: [
      "Permanently delete one entity type that is not in use. Homebox answers with an error when items or locations still have this type.",
      "Give them another type first with homebox_update_item.",
    ],
    input: { ...tools.collection, entityTypeId: id("Entity type") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteEntityType(tools.token(args), args.entityTypeId),
    done: "Entity type deleted",
  });
}

function registerTemplateTools(tools: ToolRegistrar): void {
  tools.add("list_templates", {
    title: "List Templates",
    description: [
      "List all item templates of a collection with ID, name and description, sorted by name.",
      "The default values of one template come from homebox_get_template.",
      "Use homebox_create_item_from_template to create an item.",
    ],
    input: tools.collection,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listEntityTemplates(tools.token(args)),
    done: "Templates returned",
  });

  tools.add("create_item_from_template", {
    title: "Create Item From Template",
    description: [
      "Create one item from a template. Homebox copies the quantity, manufacturer, model, insurance, warranty and custom fields of the template. It does not copy the default name, description, tags and location, so pass them here.",
      "Use homebox_create_item when no template fits, because it can set all details, tags by name and a photo in one call.",
      "Details without a parameter here, such as notes or other values of the custom fields, can be set afterwards with homebox_update_item.",
    ],
    input: {
      ...tools.collection,
      templateId: id("Template"),
      name: z.string().min(1).max(255).describe("Item name."),
      parentId: z.string().min(1).describe("ID of the location or item that will contain the new item. Homebox requires it here."),
      locationId: z.string().min(1).optional().describe("Only when parentId is another item: ID of the location where the new item is kept. Default: the location of that item."),
      description: z.string().optional().describe("Short description. Not copied from the template."),
      quantity: z.number().nonnegative().optional().describe("Quantity. Default: from the template."),
      entityTypeId: z.string().min(1).optional().describe("Entity type ID. Default: the default item type."),
      tagIds: z.array(z.string().min(1)).optional().describe("Tag IDs. Not copied from the template."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, templateId, ...item }) =>
      tools.homebox.createEntityFromTemplate(tools.token({ sessionKey, token }), templateId, item),
    done: "Item created from template",
  });

  tools.add("get_template", {
    title: "Get Template",
    description: [
      "Get one template with all its default values, default tags, default location and custom fields.",
      "Template IDs come from homebox_list_templates.",
    ],
    input: { ...tools.collection, templateId: id("Template") },
    hints: READS,
    run: (args) => tools.homebox.getEntityTemplate(tools.token(args), args.templateId),
    done: "Template returned",
  });

  tools.add("create_template", {
    title: "Create Template",
    description: [
      "Create a template with default values for new items of the same kind, and return it with its ID. Existing items are not changed.",
      "Use homebox_create_item_from_template to apply it.",
    ],
    input: {
      ...tools.collection,
      name: z.string().min(1).max(255).describe("Name of the template."),
      ...templateFields(),
      defaultLocationId: z.string().min(1).optional().describe("ID of the default location."),
      customFields: customFields.optional().describe("Custom fields for new items as name and default value. Values are stored as text."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, ...template }) => tools.homebox.createEntityTemplate(tools.token({ sessionKey, token }), template),
    done: "Template created",
  });

  tools.add("update_template", {
    title: "Update Template",
    description: [
      "Change one template. Fields that are not given keep their value, and items that were created from the template are not changed.",
      "The current values come from homebox_get_template.",
      "Items that already exist are changed with homebox_update_item.",
    ],
    input: {
      ...tools.collection,
      templateId: id("Template"),
      name: z.string().min(1).max(255).optional().describe("New name."),
      ...templateFields(),
      defaultLocationId: z.string().min(1).nullable().optional().describe("ID of the default location. null removes it."),
      customFields: customFields.optional().describe("Custom fields as name and default value. null removes the field; fields that are not named stay."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, templateId, ...changes }) =>
      tools.homebox.updateEntityTemplate(tools.token({ sessionKey, token }), templateId, someChange(changes)),
    done: "Template updated",
  });

  tools.add("delete_template", {
    title: "Delete Template",
    description: [
      "Permanently delete one template. Items that were created from it stay, and entity types that had it as default lose the default.",
      "To keep the template with other values, use homebox_update_template.",
    ],
    input: { ...tools.collection, templateId: id("Template") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteEntityTemplate(tools.token(args), args.templateId),
    done: "Template deleted",
  });
}

function templateFields() {
  return {
    description: z.string().max(1000).optional().describe("What the template is for."),
    notes: z.string().max(1000).optional().describe("Notes of the template."),
    defaultName: z.string().max(255).optional().describe("Default item name."),
    defaultDescription: z.string().max(1000).optional().describe("Default item description."),
    defaultQuantity: z.number().nonnegative().optional().describe("Default quantity."),
    defaultManufacturer: z.string().max(255).optional().describe("Default manufacturer."),
    defaultModelNumber: z.string().max(255).optional().describe("Default model."),
    defaultInsured: z.boolean().optional().describe("Whether new items are insured."),
    defaultLifetimeWarranty: z.boolean().optional().describe("Whether new items have a warranty that never ends."),
    defaultWarrantyDetails: z.string().max(1000).optional().describe("Default warranty details."),
    defaultTagIds: z.array(z.string().min(1)).optional().describe("Tag IDs for new items. They replace the current list."),
    includeWarrantyFields: z.boolean().optional().describe("Show the warranty fields in the Homebox form."),
    includePurchaseFields: z.boolean().optional().describe("Show the purchase fields in the Homebox form."),
    includeSoldFields: z.boolean().optional().describe("Show the sale fields in the Homebox form."),
  };
}

function registerActionTools(tools: ToolRegistrar): void {
  tools.add("run_inventory_action", {
    title: "Run Inventory Action",
    description: [
      "Run one repair action on the whole collection. It only fills in missing data, never overwrites or deletes anything, and returns the number of changed entries.",
      "To choose the main photo of an item, use homebox_set_primary_photo.",
    ],
    input: {
      ...tools.collection,
      // Homebox also has set-primary-photos, but it marks a second main photo on items that already have one.
      action: z.enum(["create_missing_thumbnails", "ensure_asset_ids", "ensure_import_refs"]).describe(
        "create_missing_thumbnails makes thumbnails for photos without one. ensure_asset_ids gives an asset ID to entries without one. ensure_import_refs adds the reference that a CSV import uses to recognize an item.",
      ),
    },
    hints: EDITS,
    run: ({ action, ...args }) => {
      const token = tools.token(args);
      if (action === "create_missing_thumbnails") return tools.homebox.createMissingThumbnails(token);
      if (action === "ensure_asset_ids") return tools.homebox.ensureAssetIds(token);
      return tools.homebox.ensureImportRefs(token);
    },
    done: "Inventory action completed",
  });

  tools.add("wipe_inventory", {
    title: "Wipe Inventory",
    description: [
      "Permanently delete EVERY item and EVERY location of a collection with their attachments. This cannot be undone. Without collectionId the default collection is wiped, so always pass collectionId.",
      OWNER_ONLY,
      "Use homebox_start_collection_export first to keep a backup.",
      "To delete single items, use homebox_delete_item.",
    ],
    input: {
      ...tools.collection,
      wipeTags: z.boolean().optional().describe("Also delete all tags. Default false."),
      wipeLocations: z.boolean().optional().describe("Homebox 0.27 deletes the locations even when this is false."),
      wipeMaintenance: z.boolean().optional().describe("Also delete all maintenance entries. Default false."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, ...options }) => tools.homebox.wipeInventory(tools.token({ sessionKey, token }), options),
    done: "Inventory wiped",
  });

  tools.add("zero_item_time_fields", {
    title: "Zero Item Time Fields",
    description: [
      "Repair the purchase, sold and warranty dates of every item in a collection: a stored time of day is removed, because it can make a date show one day off, and invalid dates are cleared. The old values cannot be restored.",
      "To correct a date of one item, use homebox_update_item.",
    ],
    input: tools.collection,
    hints: EDITS,
    run: (args) => tools.homebox.zeroItemTimeFields(tools.token(args)),
    done: "Item time fields zeroed",
  });
}

function registerNotifierTools(tools: ToolRegistrar): void {
  const notifierUrl = z.string().min(1);
  tools.add("list_notifiers", {
    title: "List Notifiers",
    description: [
      "List all notifiers of the signed-in user in a collection, sorted by name, with ID, name, address and isActive. Homebox uses the active ones to send reminders about maintenance that is due. An address can contain a password or token, so do not repeat it without need.",
      "The maintenance entries themselves come from homebox_list_maintenance.",
    ],
    input: tools.collection,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listNotifiers(tools.token(args)),
    done: "Notifiers returned",
  });

  tools.add("create_notifier", {
    title: "Create Notifier",
    description: [
      "Create a notifier that sends maintenance reminders to an outside service, such as Discord or ntfy, and return it with its ID. No message is sent yet.",
      "Check the address first with homebox_test_notifier.",
    ],
    input: {
      ...tools.collection,
      name: z.string().min(1).max(255).describe("Name of the notifier."),
      url: notifierUrl.describe("Address in Shoutrrr format, for example discord://token@id. It often contains a secret."),
      isActive: z.boolean().optional().describe("false saves the notifier without using it. Default true."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, ...notifier }) =>
      tools.homebox.createNotifier(tools.token({ sessionKey, token }), { ...notifier, isActive: notifier.isActive ?? true }),
    done: "Notifier created",
  });

  tools.add("test_notifier", {
    title: "Test Notifier",
    description: [
      "Send one real test message to a notifier address. Nothing is saved, and the receiver sees the message.",
      "Use it before a new address is saved with homebox_create_notifier.",
    ],
    input: { ...tools.collection, url: notifierUrl.describe("Address in Shoutrrr format.") },
    hints: ADDS,
    run: (args) => tools.homebox.testNotifier(tools.token(args), args.url),
    done: "Test message sent",
  });

  tools.add("update_notifier", {
    title: "Update Notifier",
    description: [
      "Change one notifier, for example switch it off with isActive false. Fields that are not given keep their value.",
      "Notifier IDs come from homebox_list_notifiers.",
    ],
    input: {
      ...tools.collection,
      notifierId: id("Notifier"),
      name: z.string().min(1).max(255).optional().describe("New name."),
      url: notifierUrl.optional().describe("New address in Shoutrrr format."),
      isActive: z.boolean().optional().describe("Whether Homebox sends reminders to it."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, notifierId, ...changes }) =>
      tools.homebox.updateNotifier(tools.token({ sessionKey, token }), notifierId, someChange(changes)),
    done: "Notifier updated",
  });

  tools.add("delete_notifier", {
    title: "Delete Notifier",
    description: [
      "Permanently delete one notifier.",
      "To stop the reminders only for some time, set isActive to false with homebox_update_notifier.",
    ],
    input: { ...tools.collection, notifierId: id("Notifier") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteNotifier(tools.token(args), args.notifierId),
    done: "Notifier deleted",
  });
}

function registerAccountTools(tools: ToolRegistrar): void {
  tools.add("get_user_self", {
    title: "Get Current User",
    description: [
      "Get the signed-in Homebox user: ID, name, email and the ID of the default collection.",
      "Interface preferences come from homebox_get_user_settings.",
    ],
    input: tools.auth,
    hints: READS,
    run: (args) => tools.homebox.getUserSelf(tools.token(args)),
    done: "Current user returned",
  });

  tools.add("update_user_self", {
    title: "Update Current User",
    description: [
      "Change the name or email of the signed-in user. A field that is not given keeps its value. The email is also the login name, so a new one is needed at the next sign-in.",
      "Use homebox_change_password for the password.",
    ],
    input: {
      ...tools.auth,
      name: z.string().min(1).optional().describe("New name."),
      email: z.string().email().optional().describe("New email address."),
    },
    hints: EDITS,
    run: ({ sessionKey, token, ...changes }) => tools.homebox.updateUserSelf(tools.token({ sessionKey, token }), someChange(changes)),
    done: "Current user updated",
  });

  tools.add("delete_user_self", {
    title: "Delete Current User",
    description: [
      "Permanently delete the account of the signed-in user. This cannot be undone, and the user can no longer sign in.",
      "To only sign the user out everywhere, use homebox_revoke_all_tokens.",
    ],
    input: tools.auth,
    hints: EDITS,
    run: (args) => tools.homebox.deleteUserSelf(tools.token(args)),
    done: "Current user deleted",
  });

  tools.add("get_user_settings", {
    title: "Get User Settings",
    description: [
      "Get the preferences of the signed-in user in the Homebox web interface, such as theme and language. They do not affect the results of these tools.",
      "Name, email and default collection come from homebox_get_user_self.",
    ],
    input: tools.auth,
    hints: READS,
    run: (args) => tools.homebox.getUserSettings(tools.token(args)),
    done: "User settings returned",
  });

  tools.add("update_user_settings", {
    title: "Update User Settings",
    description: [
      "Change preferences of the signed-in user in the Homebox web interface. Settings that are not given keep their value. Homebox does not check the names.",
      "Read the existing names first with homebox_get_user_settings.",
    ],
    input: { ...tools.auth, settings: z.record(z.string(), z.unknown()).describe("Settings to change as name and value.") },
    hints: EDITS,
    run: (args) => tools.homebox.updateUserSettings(tools.token(args), someChange(args.settings)),
    done: "User settings updated",
  });

  tools.add("change_password", {
    title: "Change Password",
    description: [
      "Change the password of the signed-in user, who must know the current one. This session and the API keys keep working. All other sessions of the user end.",
      "For a forgotten password, use homebox_forgot_password.",
    ],
    input: {
      ...tools.auth,
      currentPassword: password.describe("Current password."),
      newPassword: password.describe("New password."),
    },
    hints: ADDS,
    run: (args) => tools.homebox.changePassword(tools.token(args), args.currentPassword, args.newPassword),
    done: "Password changed",
  });

  tools.add("register_user", {
    title: "Register User",
    description: [
      "Create a new Homebox account. Needs no login, but registration must be enabled on the Homebox server.",
      "Use homebox_login afterwards to work as this user.",
    ],
    input: {
      name: z.string().min(1).describe("Name of the user."),
      email: z.string().email().describe("Email address, which is also the login name."),
      password: password.describe("Password of the new account."),
      groupToken: z.string().min(1).optional().describe("Token of a collection invitation. The user then joins that collection instead of getting a new one."),
    },
    hints: ADDS,
    run: ({ groupToken, ...user }) => tools.homebox.registerUser({ ...user, ...(groupToken ? { token: groupToken } : {}) }),
    done: "User registered",
  });

  tools.add("forgot_password", {
    title: "Forgot Password",
    description: [
      "Ask Homebox to send an email with a password reset token. Needs no login. The answer is the same whether or not the account exists.",
      "Use homebox_reset_password with the token from the email.",
    ],
    input: { email: z.string().email().describe("Email address of the account.") },
    hints: ADDS,
    run: (args) => tools.homebox.forgotPassword({ email: args.email }),
    done: "Password reset requested",
  });

  tools.add("reset_password", {
    title: "Reset Password",
    description: [
      "Set a new password with the token from a password reset email. Needs no login. The token works only once and expires after one hour.",
      "homebox_forgot_password sends that email.",
    ],
    input: {
      token: z.string().min(20).describe("Reset token from the email."),
      password: z.string().min(6).describe("New password, at least 6 characters."),
    },
    hints: { ...ADDS, destructiveHint: true },
    run: (args) => tools.homebox.resetPassword({ token: args.token, password: args.password }),
    done: "Password reset completed",
  });

  tools.add("revoke_token", {
    title: "Revoke Token",
    description: [
      "End the Homebox token of this session on the Homebox server. Later calls with it fail.",
      "homebox_logout only forgets the session on the MCP server.",
      "To end the tokens of all devices, use homebox_revoke_all_tokens.",
    ],
    input: tools.auth,
    hints: EDITS,
    run: (args) => tools.homebox.logout(tools.token(args)),
    done: "Homebox token revoked",
  });

  tools.add("revoke_all_tokens", {
    title: "Revoke All Tokens",
    description: [
      "Sign the user out of Homebox everywhere, on every device and in this session. Later calls need a new sign-in. API keys keep working.",
      "To end only this session, use homebox_revoke_token.",
    ],
    input: tools.auth,
    hints: { ...EDITS, destructiveHint: true },
    run: (args) => tools.homebox.logoutAll(tools.token(args)),
    done: "All Homebox tokens revoked",
  });

  tools.add("list_api_keys", {
    title: "List API Keys",
    description: [
      "List all API keys of the signed-in user with ID, name and expiry date, the newest first. The secret keys themselves are not included and cannot be shown again.",
      "For a lost key, create a new one with homebox_create_api_key.",
    ],
    input: tools.auth,
    output: arrayDataOutput,
    hints: READS,
    run: (args) => tools.homebox.listApiKeys(tools.token(args)),
    done: "API keys returned",
  });

  tools.add("create_api_key", {
    title: "Create API Key",
    description: [
      "Create an API key with all rights of the signed-in user, for a program that needs access without a password. The secret key, which starts with hb_, is in the result and Homebox never shows it again.",
      "To cancel a key, use homebox_delete_api_key.",
    ],
    input: {
      ...tools.auth,
      name: z.string().min(1).max(255).describe("Name that tells where the key is used."),
      expiresAt: dateTime.optional().describe("Date and time when the key expires, for example 2026-12-31T23:59:59Z. Default 30 days from now."),
    },
    hints: ADDS,
    run: ({ sessionKey, token, ...key }) => tools.homebox.createApiKey(tools.token({ sessionKey, token }), key),
    done: "API key created",
  });

  tools.add("delete_api_key", {
    title: "Delete API Key",
    description: [
      "Permanently delete one API key. Everything that uses the key loses access at once.",
      "Key IDs come from homebox_list_api_keys.",
    ],
    input: { ...tools.auth, apiKeyId: id("API key") },
    hints: EDITS,
    run: (args) => tools.homebox.deleteApiKey(tools.token(args), args.apiKeyId),
    done: "API key deleted",
  });
}

function registerLabelTools(tools: ToolRegistrar): void {
  tools.add("create_qr_code", {
    title: "Create QR Code",
    description: [
      "Turn any text or address into a QR code image (JPEG). Saves nothing in Homebox.",
      "For a finished label of an item, use homebox_get_labelmaker_label.",
    ],
    input: { ...tools.auth, data: z.string().min(1).describe("Text of the QR code, for example the address of an item in Homebox.") },
    output: downloadedFileOutput,
    hints: { ...READS, openWorldHint: false },
    run: (args) => tools.homebox.createQrCode(tools.token(args), args.data),
    done: "QR code created",
  });

  tools.add("get_labelmaker_label", {
    title: "Get Label",
    description: [
      "Get the printable label of an item, location or asset as a PNG image with name, asset ID and QR code.",
      !tools.readOnly && "With print=true Homebox sends the label to its own printer instead and answers with a short text.",
      "For a QR code with other content, use homebox_create_qr_code.",
    ],
    input: {
      ...tools.collection,
      kind: z.enum(["item", "location", "asset", "entity"]).describe("What id refers to. entity works for items and locations."),
      id: z.string().min(1).describe("Item or location ID. For kind asset use the asset ID, for example 000-042."),
      ...tools.when(!tools.readOnly, {
        print: z.boolean().optional().describe("Print on the printer of the Homebox server instead of returning the image. Default false."),
      }),
    },
    output: downloadedFileOutput,
    hints: tools.readOnly ? { ...READS, openWorldHint: false } : { ...ADDS, openWorldHint: false },
    run: (args) => tools.homebox.labelmaker(tools.token(args), args.kind, args.id, args.print ?? false),
    done: "Label returned",
  });
}

function registerApiRequestTool(tools: ToolRegistrar): void {
  const methods = HTTP_METHODS.filter((method) => method === "GET" || (!tools.readOnly && (method !== "DELETE" || tools.allowDestructive)));
  tools.add("api_request", {
    title: "Homebox API Request",
    description: [
      "Call any endpoint of the Homebox REST API. Use it only when no other tool covers the endpoint or field.",
      !tools.readOnly && "Nothing is checked or merged: a PUT replaces the whole object, so read it first and send every field back.",
      tools.readOnly && "This server is read-only, so only GET is possible.",
      "The request goes only to the configured Homebox server.",
    ],
    input: {
      ...tools.collection,
      method: z.enum(methods).default("GET").describe("HTTP method."),
      path: z.string().min(1).describe("Relative path that starts with /api/v1/. A full address is rejected."),
      query: z.record(z.string(), queryValue).optional().describe("Query parameters as name and value."),
      ...tools.when(!tools.readOnly, { body: z.unknown().optional().describe("JSON body for POST, PUT and PATCH.") }),
    },
    hints: tools.readOnly ? READS : { ...ADDS, destructiveHint: true },
    confirm: tools.readOnly ? undefined : (args) => args.method !== "GET",
    run: ({ method, path, query, body, ...args }) => tools.homebox.apiRequest(method, path, { token: tools.token(args), query, body }),
    done: "Homebox API request completed",
  });
}
