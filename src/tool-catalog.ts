// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { HomeboxMcpError } from "./errors.js";

const TOOL_PREFIX = "homebox_";
const GROUP_PREFIX = "group:";

/** Each level contains the previous one. */
const LEVELS = ["standard", "extended", "full"] as const;
type ToolLevel = (typeof LEVELS)[number];

const TOOL_PROFILES = [...LEVELS, "attachments", "none"] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

interface ToolSpec {
  group: string;
  /** Smallest profile that contains the tool. */
  level: ToolLevel;
  /** Still useful when HOMEBOX_MCP_READ_ONLY blocks every Homebox write. */
  readOnlyMode?: true;
  /** Removes data or replaces whole records. Needs confirm=true and disappears with HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false. */
  destructive?: true;
  /** Manages a Homebox session of this server. Always rejected on MCP OAuth connections. */
  session?: true;
  /** Works only with an address chosen by the caller, or restores such addresses. */
  externalUrl?: true;
  /** Part of the attachments profile. */
  attachmentsProfile?: true;
}

const TOOL_CATALOG = {
  login: { group: "session", level: "standard", readOnlyMode: true, session: true, attachmentsProfile: true },
  logout: { group: "session", level: "standard", readOnlyMode: true, session: true, attachmentsProfile: true },
  register_token: { group: "session", level: "full", readOnlyMode: true, session: true, attachmentsProfile: true },
  refresh_session: { group: "session", level: "full", readOnlyMode: true, session: true, attachmentsProfile: true },

  list_items: { group: "items", level: "standard", readOnlyMode: true },
  get_item: { group: "items", level: "standard", readOnlyMode: true },
  create_item: { group: "items", level: "standard" },
  update_item: { group: "items", level: "standard" },
  delete_item: { group: "items", level: "standard", destructive: true },
  upsert_items_bulk: { group: "items", level: "standard" },
  list_custom_fields: { group: "items", level: "standard", readOnlyMode: true },
  get_item_path: { group: "items", level: "extended", readOnlyMode: true },
  duplicate_item: { group: "items", level: "extended" },
  search_from_barcode: { group: "items", level: "extended", readOnlyMode: true },

  list_locations: { group: "locations", level: "standard", readOnlyMode: true },
  create_location: { group: "locations", level: "standard" },
  update_location: { group: "locations", level: "standard" },
  delete_location: { group: "locations", level: "standard", destructive: true },
  resolve_location: { group: "locations", level: "extended", readOnlyMode: true },
  list_location_tree: { group: "locations", level: "extended", readOnlyMode: true },

  list_tags: { group: "tags", level: "standard", readOnlyMode: true },
  resolve_tags: { group: "tags", level: "standard", readOnlyMode: true },
  update_tag: { group: "tags", level: "extended" },
  delete_tag: { group: "tags", level: "extended", destructive: true },

  list_attachments: { group: "attachments", level: "full", readOnlyMode: true, attachmentsProfile: true },
  upload_attachment: { group: "attachments", level: "standard", attachmentsProfile: true },
  download_attachment: { group: "attachments", level: "standard", readOnlyMode: true, attachmentsProfile: true },
  delete_attachment: { group: "attachments", level: "standard", destructive: true, attachmentsProfile: true },
  set_primary_photo: { group: "attachments", level: "standard", attachmentsProfile: true },
  create_external_attachment: { group: "attachments", level: "extended", externalUrl: true, attachmentsProfile: true },
  update_attachment: { group: "attachments", level: "extended", attachmentsProfile: true },
  cleanup_duplicate_photos: { group: "attachments", level: "extended", destructive: true, attachmentsProfile: true },

  list_maintenance: { group: "maintenance", level: "standard", readOnlyMode: true },
  create_maintenance_entry: { group: "maintenance", level: "standard" },
  update_maintenance_entry: { group: "maintenance", level: "standard" },
  delete_maintenance_entry: { group: "maintenance", level: "standard", destructive: true },

  get_statistics: { group: "statistics", level: "standard", readOnlyMode: true },

  import_inventory_csv: { group: "csv", level: "extended", destructive: true },
  export_inventory_csv: { group: "csv", level: "extended", readOnlyMode: true },

  list_entity_types: { group: "entity-types", level: "extended", readOnlyMode: true },
  create_entity_type: { group: "entity-types", level: "full" },
  update_entity_type: { group: "entity-types", level: "full" },
  delete_entity_type: { group: "entity-types", level: "full", destructive: true },

  list_templates: { group: "templates", level: "extended", readOnlyMode: true },
  create_item_from_template: { group: "templates", level: "extended" },
  get_template: { group: "templates", level: "full", readOnlyMode: true },
  create_template: { group: "templates", level: "full" },
  update_template: { group: "templates", level: "full" },
  delete_template: { group: "templates", level: "full", destructive: true },

  run_inventory_action: { group: "actions", level: "extended" },
  wipe_inventory: { group: "actions", level: "full", destructive: true },
  zero_item_time_fields: { group: "actions", level: "full", destructive: true },

  list_collections: { group: "collections", level: "standard", readOnlyMode: true },
  create_collection: { group: "collections", level: "full" },
  update_collection: { group: "collections", level: "full" },
  delete_collection: { group: "collections", level: "full", destructive: true },

  list_collection_invitations: { group: "members", level: "full", readOnlyMode: true },
  create_collection_invitation: { group: "members", level: "full" },
  accept_collection_invitation: { group: "members", level: "full" },
  delete_collection_invitation: { group: "members", level: "full", destructive: true },
  list_collection_members: { group: "members", level: "full", readOnlyMode: true },
  remove_collection_member: { group: "members", level: "full", destructive: true },

  list_collection_exports: { group: "backup", level: "full", readOnlyMode: true },
  start_collection_export: { group: "backup", level: "full" },
  download_collection_export: { group: "backup", level: "full", readOnlyMode: true },
  delete_collection_export: { group: "backup", level: "full", destructive: true },
  import_collection_zip: { group: "backup", level: "full", externalUrl: true },

  list_notifiers: { group: "notifiers", level: "full", readOnlyMode: true },
  create_notifier: { group: "notifiers", level: "full", externalUrl: true },
  test_notifier: { group: "notifiers", level: "full", externalUrl: true },
  update_notifier: { group: "notifiers", level: "full", externalUrl: true },
  delete_notifier: { group: "notifiers", level: "full", destructive: true },

  get_user_self: { group: "account", level: "full", readOnlyMode: true },
  update_user_self: { group: "account", level: "full" },
  delete_user_self: { group: "account", level: "full", destructive: true },
  get_user_settings: { group: "account", level: "full", readOnlyMode: true },
  update_user_settings: { group: "account", level: "full" },
  change_password: { group: "account", level: "full" },
  register_user: { group: "account", level: "full" },
  forgot_password: { group: "account", level: "full" },
  reset_password: { group: "account", level: "full" },
  revoke_token: { group: "account", level: "full", readOnlyMode: true },
  revoke_all_tokens: { group: "account", level: "full", readOnlyMode: true },
  list_api_keys: { group: "account", level: "full", readOnlyMode: true },
  create_api_key: { group: "account", level: "full" },
  delete_api_key: { group: "account", level: "full", destructive: true },

  create_qr_code: { group: "labels", level: "full", readOnlyMode: true },
  get_labelmaker_label: { group: "labels", level: "full", readOnlyMode: true },

  status: { group: "server", level: "full", readOnlyMode: true },
  list_currencies: { group: "server", level: "full", readOnlyMode: true },

  api_request: { group: "api", level: "extended", readOnlyMode: true },
} as const satisfies Record<string, ToolSpec>;

/** Tool name without the `homebox_` prefix. */
export type ToolName = keyof typeof TOOL_CATALOG;
type ToolGroup = (typeof TOOL_CATALOG)[ToolName]["group"];

const TOOL_NAMES = Object.keys(TOOL_CATALOG) as ToolName[];

/** Names of version 0.5 and the tool that took over, so that an old configuration gets a useful error. */
const RENAMED_TOOLS: Record<string, ToolName> = {
  list_entities: "list_items",
  get_asset_by_asset_id: "list_items",
  get_entity: "get_item",
  create_entity: "create_item",
  create_item_full: "create_item",
  put_item: "update_item",
  patch_item: "update_item",
  put_entity: "update_item",
  patch_entity: "update_item",
  delete_entity: "delete_item",
  import_items_bulk: "upsert_items_bulk",
  duplicate_entity: "duplicate_item",
  get_entity_path: "get_item_path",
  list_entities_tree: "list_location_tree",
  export_entities: "export_inventory_csv",
  bill_of_materials: "export_inventory_csv",
  import_entities: "import_inventory_csv",
  list_entity_field_names: "list_custom_fields",
  list_entity_field_values: "list_custom_fields",
  list_custom_field_values: "list_custom_fields",
  find_or_create_location: "resolve_location",
  get_tag: "list_tags",
  list_entity_attachments: "list_attachments",
  upload_entity_attachment: "upload_attachment",
  download_entity_attachment: "download_attachment",
  delete_entity_attachment: "delete_attachment",
  update_entity_attachment: "update_attachment",
  create_external_entity_attachment: "create_external_attachment",
  set_primary_attachment: "set_primary_photo",
  upload_primary_photo_from_file: "set_primary_photo",
  replace_primary_photo: "set_primary_photo",
  ensure_primary_photo: "set_primary_photo",
  list_entity_maintenance: "list_maintenance",
  create_entity_maintenance: "create_maintenance_entry",
  list_group_statistics: "get_statistics",
  list_location_statistics: "get_statistics",
  list_tag_statistics: "get_statistics",
  list_purchase_price_statistics: "get_statistics",
  list_entity_templates: "list_templates",
  get_entity_template: "get_template",
  create_entity_template: "create_template",
  update_entity_template: "update_template",
  delete_entity_template: "delete_template",
  create_entity_from_template: "create_item_from_template",
  action_create_missing_thumbnails: "run_inventory_action",
  action_ensure_asset_ids: "run_inventory_action",
  action_ensure_import_refs: "run_inventory_action",
  action_set_primary_photos: "set_primary_photo",
  action_wipe_inventory: "wipe_inventory",
  action_zero_item_time_fields: "zero_item_time_fields",
  get_group: "list_collections",
  create_group: "create_collection",
  update_group: "update_collection",
  delete_group: "delete_collection",
  list_group_invitations: "list_collection_invitations",
  create_group_invitation: "create_collection_invitation",
  accept_group_invitation: "accept_collection_invitation",
  delete_group_invitation: "delete_collection_invitation",
  list_group_members: "list_collection_members",
  remove_group_member: "remove_collection_member",
  list_group_exports: "list_collection_exports",
  get_group_export: "list_collection_exports",
  start_group_export: "start_collection_export",
  download_group_export_artifact: "download_collection_export",
  delete_group_export: "delete_collection_export",
  import_group_zip: "import_collection_zip",
  logout_homebox: "revoke_token",
  logout_all_homebox: "revoke_all_tokens",
};

export interface ToolSelectionOptions {
  profile?: ToolProfile;
  /** Tool names or `group:<name>` added to the profile. */
  include?: string[];
  /** Tool names or `group:<name>` removed from the profile. Wins over include. */
  exclude?: string[];
  readOnly?: boolean;
  allowDestructive?: boolean;
  allowExternalUrls?: boolean;
  /** The connection uses MCP OAuth, so tools that manage sessions cannot work. */
  oauthConnection?: boolean;
}

/** Selects the tools to advertise. Safety switches win over the profile and over include. */
export function selectTools(options: ToolSelectionOptions = {}): Set<ToolName> {
  const profile = options.profile ?? "standard";
  const included = new Set(expandEntries(options.include ?? [], "HOMEBOX_MCP_TOOLS_INCLUDE"));
  const excluded = new Set(expandEntries(options.exclude ?? [], "HOMEBOX_MCP_TOOLS_EXCLUDE"));
  return new Set(TOOL_NAMES.filter((name) =>
    (inProfile(name, profile) || included.has(name)) && !excluded.has(name) && !blockedBy(name, options)));
}

/** Include entries that have no effect, because a safety switch hides every tool they name. */
export function ineffectiveIncludes(options: ToolSelectionOptions): Array<{ entry: string; reason: string }> {
  return (options.include ?? []).flatMap((entry) => {
    const reasons = expandEntries([entry], "HOMEBOX_MCP_TOOLS_INCLUDE").map((name) => blockedBy(name, options));
    const reason = reasons[0];
    return reason && reasons.every(Boolean) ? [{ entry, reason }] : [];
  });
}

/** Groups that the operator could enable: not a single tool is advertised, although no safety switch hides them all. */
export function disabledGroups(options: ToolSelectionOptions): ToolGroup[] {
  const groupsOf = (names: Iterable<ToolName>): Set<ToolGroup> => new Set([...names].map((name) => TOOL_CATALOG[name].group));
  const enabled = groupsOf(selectTools(options));
  return [...groupsOf(TOOL_NAMES.filter((name) => !blockedBy(name, options)))].filter((group) => !enabled.has(group));
}

export function isDestructiveTool(name: ToolName): boolean {
  return specOf(name).destructive === true;
}

/** Joins sentences and leaves out those that name a tool that is not offered. */
export function offeredText(sentences: Array<string | false | undefined>, selected: ReadonlySet<ToolName>): string {
  return sentences
    .filter((sentence) => sentence && [...sentence.matchAll(/\bhomebox_([a-z_]+)/g)].every((match) => selected.has(match[1] as ToolName)))
    .join(" ");
}

export function parseToolProfile(raw: string): ToolProfile {
  const profile = TOOL_PROFILES.find((candidate) => candidate === raw);
  if (profile) return profile;
  const hint = raw === "core"
    ? " The core profile was removed in 0.6.0: use 'standard', and HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false or HOMEBOX_MCP_READ_ONLY=true to limit changes."
    : "";
  throw new HomeboxMcpError("config", `HOMEBOX_MCP_TOOL_PROFILE must be one of: ${TOOL_PROFILES.join(", ")}.${hint}`);
}

export function validateToolSelection(options: ToolSelectionOptions): void {
  selectTools(options);
  if (options.profile === "none" && !options.include?.length) {
    throw new HomeboxMcpError("config", "HOMEBOX_MCP_TOOL_PROFILE=none needs HOMEBOX_MCP_TOOLS_INCLUDE; otherwise the server has no tools");
  }
}

function specOf(name: ToolName): ToolSpec {
  return TOOL_CATALOG[name];
}

function inProfile(name: ToolName, profile: ToolProfile): boolean {
  if (profile === "none") return false;
  const spec = specOf(name);
  if (profile === "attachments") return spec.attachmentsProfile === true;
  return LEVELS.indexOf(spec.level) <= LEVELS.indexOf(profile);
}

function blockedBy(name: ToolName, options: ToolSelectionOptions): string | undefined {
  const spec = specOf(name);
  if (options.readOnly && !spec.readOnlyMode) return "HOMEBOX_MCP_READ_ONLY=true";
  if (options.allowDestructive === false && spec.destructive) return "HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false";
  if (options.allowExternalUrls === false && spec.externalUrl) return "HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false";
  if (options.oauthConnection && spec.session) return "HOMEBOX_MCP_OAUTH_ENABLED=true";
  return undefined;
}

function expandEntries(entries: string[], key: string): ToolName[] {
  return entries.flatMap((raw) => {
    const entry = raw.trim().toLowerCase();
    if (entry.startsWith(GROUP_PREFIX)) {
      const group = entry.slice(GROUP_PREFIX.length);
      const names = TOOL_NAMES.filter((name) => TOOL_CATALOG[name].group === group);
      if (names.length > 0) return names;
      const groups = [...new Set(TOOL_NAMES.map((name) => TOOL_CATALOG[name].group))];
      throw new HomeboxMcpError("config", `${key} names an unknown group '${group}'. Groups: ${groups.join(", ")}`);
    }
    const name = entry.startsWith(TOOL_PREFIX) ? entry.slice(TOOL_PREFIX.length) : entry;
    if (Object.hasOwn(TOOL_CATALOG, name)) return [name as ToolName];
    if (Object.hasOwn(RENAMED_TOOLS, name)) {
      throw new HomeboxMcpError("config", `${key} names ${TOOL_PREFIX}${name}, which was replaced in 0.6.0. Use ${TOOL_PREFIX}${RENAMED_TOOLS[name]}`);
    }
    throw new HomeboxMcpError("config", `${key} names an unknown tool '${raw.trim()}'`);
  });
}
