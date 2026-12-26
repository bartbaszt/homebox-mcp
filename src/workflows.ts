// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { createHash } from "node:crypto";

import type { HomeboxClient, JsonObject } from "./homebox-client.js";
import { mayBeStoredAs, mergeEntityForPut } from "./homebox-client.js";
import { HomeboxMcpError, toSafeError } from "./errors.js";
import { throwIfAborted } from "./request-context.js";

type FieldValue = string | number | boolean | null | Array<string | number | boolean>;
type DedupeKey = "externalAssetId" | "orderId" | "name";
type ItemIdentity = Partial<Record<DedupeKey, string>>;

const DEDUPE_KEYS_BY_STRENGTH: DedupeKey[] = ["externalAssetId", "orderId", "name"];

export interface ResolveTagsInput {
  labels?: string[];
  createMissing?: boolean;
  dryRun?: boolean;
}

export interface ResolvedTag {
  name: string;
  id?: string;
  created: boolean;
  tag?: JsonObject;
}

export interface ResolveTagsResult {
  requested: string[];
  resolved: ResolvedTag[];
  unresolved: string[];
  toCreate: string[];
  dryRun: boolean;
}

export interface FindOrCreateLocationInput {
  locationName: string;
  parentId?: string;
  createMissing?: boolean;
  dryRun?: boolean;
}

export interface LocationResult {
  locationId?: string;
  location?: JsonObject;
  path: string[];
  created: boolean;
  matched: boolean;
  dryRun: boolean;
  toCreate: string[];
  unresolved?: string;
}

export interface ItemWorkflowInput {
  name: string;
  description?: string;
  quantity?: number;
  insured?: boolean;
  archived?: boolean;
  assetId?: string;
  serialNumber?: string;
  modelNumber?: string;
  manufacturer?: string;
  lifetimeWarranty?: boolean;
  warrantyExpires?: string;
  warrantyDetails?: string;
  purchaseTime?: string;
  purchaseDate?: string;
  purchasePrice?: number;
  purchaseFrom?: string;
  soldTime?: string;
  soldDate?: string;
  soldTo?: string;
  soldPrice?: number;
  soldNotes?: string;
  notes?: string;
  externalSource?: string;
  externalAssetId?: string;
  orderId?: string;
  sourceUrls?: string[];
  labels?: string[];
  locationId?: string;
  locationOverrideId?: string;
  locationName?: string;
  createMissingTags?: boolean;
  createMissingLocation?: boolean;
  customFields?: Record<string, FieldValue>;
  body?: JsonObject;
  photoUrl?: string;
  photoFileName?: string;
  photoContentType?: string;
  photoIsPrimary?: boolean;
  dryRun?: boolean;
}

export interface PreparedItem {
  payload: JsonObject;
  tags: ResolveTagsResult;
  location?: LocationResult;
  /** Requested tags and locations that were not found and therefore not set. */
  warnings?: string[];
}

export interface CreateItemStepError {
  stage: "details" | "photo";
  error: ReturnType<typeof toSafeError>;
}

export interface CreateItemFullResult extends PreparedItem {
  dryRun: boolean;
  itemId?: string;
  item?: unknown;
  photo?: PhotoUploadResult;
  /** Steps that failed after Homebox had already created the item. */
  errors?: CreateItemStepError[];
}

interface CreatedEntity {
  itemId: string;
  item: unknown;
  detailsError?: ReturnType<typeof toSafeError>;
}

export interface PhotoUploadInput {
  itemId: string;
  imageUrl?: string;
  fileName?: string;
  base64?: string;
  contentType?: string;
  filePath?: string;
}

interface ResolvedPhotoSource {
  source: "url" | "base64" | "file";
  url?: string;
  filePath?: string;
  fileName: string;
  contentType?: string;
  base64?: string;
  contentLength?: number;
  sha256?: string;
  cleanup?: () => Promise<void>;
}

export interface PhotoUploadResult {
  itemId: string;
  primary: boolean;
  source: "url" | "base64" | "file" | "existing";
  url?: string;
  fileName?: string;
  contentType?: string;
  contentLength?: number;
  attachment: unknown;
  warnings?: string[];
}

export interface ReplacePrimaryPhotoInput extends PhotoUploadInput {
  deletePreviousPrimary?: boolean;
}

export interface ReplacePrimaryPhotoResult extends PhotoUploadResult {
  previousPrimaryAttachmentIds: string[];
  deletedPreviousPrimaryIds: string[];
}

export interface EnsurePrimaryPhotoInput extends PhotoUploadInput {
  dedupe?: boolean;
  dedupeMode?: "name" | "hash" | "name-and-hash" | "none";
  cleanupDuplicates?: boolean;
}

export interface EnsurePrimaryPhotoResult extends PhotoUploadResult {
  reused: boolean;
  primaryAttachmentId?: string;
}

export interface CleanupDuplicatePhotosResult {
  itemId: string;
  keptPrimaryAttachmentId?: string;
  deletedAttachmentIds: string[];
  duplicateGroups: number;
  warnings: string[];
}

export interface BulkUpsertInput {
  locationId?: string;
  locationOverrideId?: string;
  locationName?: string;
  createMissingTags?: boolean;
  createMissingLocation?: boolean;
  dedupeBy?: DedupeKey[];
  /** "merge" (default) keeps the tags that a matched item already has; "replace" sets exactly the resolved labels. */
  tagMode?: "merge" | "replace";
  dryRun?: boolean;
  items: ItemWorkflowInput[];
}

export interface BulkUpsertResult {
  dryRun: boolean;
  created: unknown[];
  updated: unknown[];
  skipped: unknown[];
  errors: unknown[];
}

/** Tags and locations that the entries of one bulk call share, so that each list is read only once. */
interface WorkflowLookups {
  tags?: JsonObject[];
  locations?: JsonObject[];
}

export async function resolveTags(client: HomeboxClient, token: string, input: ResolveTagsInput, lookups: WorkflowLookups = {}): Promise<ResolveTagsResult> {
  const requested = uniqueNames(input.labels ?? []);
  const result: ResolveTagsResult = { requested, resolved: [], unresolved: [], toCreate: [], dryRun: input.dryRun === true };
  if (requested.length === 0) return result;

  const tags = (lookups.tags ??= asRecords(await client.listTags(token)));
  const exactByName = new Map<string, JsonObject>();
  const byName = new Map<string, JsonObject>();
  for (const tag of tags) {
    const name = readName(tag);
    if (!name) continue;
    exactByName.set(name, tag);
    byName.set(key(name), tag);
  }

  for (const name of requested) {
    throwIfAborted();
    const existing = exactByName.get(name) ?? byName.get(key(name));
    if (existing) {
      result.resolved.push({ name, id: readId(existing), created: false, tag: existing });
      continue;
    }
    if (!input.createMissing) {
      result.unresolved.push(name);
      continue;
    }
    if (input.dryRun) {
      result.toCreate.push(name);
      continue;
    }
    const created = toRecord(await client.createTag(token, name));
    if (!created) throw new HomeboxMcpError("homebox", `Homebox did not return a tag object after creating '${name}'`);
    const id = readId(created);
    if (!id) throw new HomeboxMcpError("homebox", `Homebox created tag '${name}' without an id`);
    tags.push(created);
    exactByName.set(readName(created), created);
    byName.set(key(name), created);
    result.resolved.push({ name, id, created: true, tag: created });
  }

  return result;
}

export async function findOrCreateLocation(client: HomeboxClient, token: string, input: FindOrCreateLocationInput, lookups: WorkflowLookups = {}): Promise<LocationResult> {
  const path = splitLocationPath(input.locationName);
  if (path.length === 0) throw new HomeboxMcpError("validation", "locationName must not be empty");

  const createMissing = input.createMissing !== false;
  const dryRun = input.dryRun === true;
  const result: LocationResult = { path, created: false, matched: false, dryRun, toCreate: [] };
  const locations = (lookups.locations ??= asRecords(await client.listLocations(token)));
  let parentId = input.parentId;
  let current: JsonObject | undefined;

  for (const part of path) {
    const match = locations.find((location) => key(readName(location)) === key(part) && sameParent(location, parentId));
    if (match) {
      current = match;
      parentId = readId(match);
      result.matched = true;
      continue;
    }

    if (!createMissing) {
      result.unresolved = part;
      return result;
    }
    result.toCreate.push(part);
    if (dryRun) return result;

    const body: JsonObject = { name: part };
    if (parentId) body.parentId = parentId;
    const created = toRecord(await client.createLocation(token, body));
    if (!created) throw new HomeboxMcpError("homebox", `Homebox did not return a location object after creating '${part}'`);
    const id = readId(created);
    if (!id) throw new HomeboxMcpError("homebox", `Homebox created location '${part}' without an id`);
    current = created;
    parentId = id;
    locations.push(created);
    result.created = true;
    result.matched = false;
  }

  result.location = current;
  result.locationId = current ? readId(current) : parentId;
  return result;
}

export async function prepareItem(client: HomeboxClient, token: string, input: ItemWorkflowInput, lookups?: WorkflowLookups): Promise<PreparedItem> {
  const tags = await resolveTags(client, token, { labels: input.labels, createMissing: input.createMissingTags === true, dryRun: input.dryRun === true }, lookups);
  const payload = buildItemPayload(input, tags.resolved.map((tag) => tag.id).filter((id): id is string => Boolean(id)));
  let location: LocationResult | undefined;

  const locationId = input.locationId;
  if (locationId) {
    payload.parentId = locationId;
  } else if (input.locationName) {
    location = await findOrCreateLocation(client, token, {
      locationName: input.locationName,
      createMissing: input.createMissingLocation !== false,
      dryRun: input.dryRun === true,
    }, lookups);
    if (location.locationId) payload.parentId = location.locationId;
  }

  const warnings = unresolvedWarnings(tags, location);
  return { payload, tags, location, ...(warnings.length > 0 ? { warnings } : {}) };
}

function unresolvedWarnings(tags: ResolveTagsResult, location: LocationResult | undefined): string[] {
  const warnings: string[] = [];
  if (tags.unresolved.length > 0) {
    warnings.push(`Tags not found and not set: ${tags.unresolved.join(", ")}. Use createMissingTags=true to create them.`);
  }
  if (location?.unresolved) {
    warnings.push(`Location '${location.path.join("/")}' not found and not set ('${location.unresolved}' is missing). Use createMissingLocation=true to create it.`);
  }
  return warnings;
}

export async function createItemFull(client: HomeboxClient, token: string, input: ItemWorkflowInput): Promise<CreateItemFullResult> {
  const prepared = await prepareItem(client, token, input);
  if (input.dryRun) return { ...prepared, dryRun: true };

  const { itemId, item, detailsError } = await createEntityWithExtras(client, token, prepared.payload);
  const errors: CreateItemStepError[] = detailsError ? [{ stage: "details", error: detailsError }] : [];
  let photo: PhotoUploadResult | undefined;
  if (input.photoUrl) {
    try {
      photo = await ensureItemPhoto(client, token, itemId, input);
    } catch (error) {
      throwIfAborted();
      errors.push({ stage: "photo", error: toSafeError(error) });
    }
  }

  return { ...prepared, dryRun: false, itemId, item, photo, ...(errors.length > 0 ? { errors } : {}) };
}

/** Homebox drops some fields on POST, so they are saved with a follow-up update. */
export async function createItem(client: HomeboxClient, token: string, body: JsonObject): Promise<unknown> {
  const { itemId, item, detailsError } = await createEntityWithExtras(client, token, body);
  if (detailsError) {
    const missing = Object.keys(splitCreatePayload(body).extra).join(", ");
    throw new HomeboxMcpError(
      detailsError.kind,
      `Homebox created item ${itemId} but did not save ${missing}: ${detailsError.message} Do not create the item again. Set these fields with homebox_update_item and this item ID.`,
      detailsError.status,
    );
  }
  return item;
}

/** Once the POST succeeds, later failures are returned with the item ID, because a blind retry would create a duplicate. */
async function createEntityWithExtras(client: HomeboxClient, token: string, payload: JsonObject): Promise<CreatedEntity> {
  const { core, extra } = splitCreatePayload(payload);
  const item = await client.createItem(token, core);
  const itemId = readId(toRecord(item));
  if (!itemId) throw new HomeboxMcpError("homebox", "Homebox accepted the new item but returned no id. Look for the item before retrying to avoid a duplicate.");
  if (Object.keys(extra).length === 0) return { itemId, item };
  try {
    const current = await client.getEntity(token, itemId);
    return { itemId, item: await client.putEntity(token, itemId, mergeEntityForPut(current, extra)) };
  } catch (error) {
    throwIfAborted();
    return { itemId, item, detailsError: toSafeError(error) };
  }
}

function splitCreatePayload(payload: JsonObject): { core: JsonObject; extra: JsonObject } {
  // Homebox silently ignores any other key on POST, so the rest must go through PUT.
  const coreKeys = new Set(["name", "description", "quantity", "parentId", "locationId", "manufacturer", "modelNumber", "entityTypeId", "tagIds"]);
  const core: JsonObject = {};
  const extra: JsonObject = {};
  for (const [key, value] of Object.entries(payload)) {
    if (coreKeys.has(key)) core[key] = value;
    else extra[key] = value;
  }
  if (typeof payload.name === "string") core.name = payload.name;
  return { core, extra };
}

async function resolveFileSource(input: PhotoUploadInput, client: HomeboxClient): Promise<ResolvedPhotoSource> {
  if (input.imageUrl) {
    const file = await client.fetchPublicUrlFile(input.imageUrl, input.fileName, input.contentType);
    return { source: "url", url: file.url, fileName: file.fileName, contentType: file.contentType, base64: file.base64, contentLength: file.contentLength };
  }
  if (input.filePath) {
    const snapshot = await client.createLocalFileSnapshot(input.filePath);
    try {
      const inspected = await client.inspectLocalPhotoFile(snapshot.filePath, input.fileName ?? snapshot.fileName, input.contentType);
      if (inspected.contentType === "image/heic") {
        const file = await client.readLocalPhotoFile(snapshot.filePath, input.fileName ?? snapshot.fileName, input.contentType);
        await snapshot.cleanup();
        return { source: "file", fileName: file.fileName, contentType: file.contentType, base64: file.base64, contentLength: file.contentLength };
      }
      return { source: "file", filePath: snapshot.filePath, ...inspected, cleanup: snapshot.cleanup };
    } catch (error) {
      await snapshot.cleanup();
      throw error;
    }
  }
  if (input.base64 && input.fileName) {
    return { source: "base64", ...(await client.validateBase64Photo(input.base64, input.fileName, input.contentType)) };
  }
  throw new HomeboxMcpError("validation", "Provide imageUrl, filePath (local file), or base64 with fileName.");
}

export async function uploadPrimaryPhoto(client: HomeboxClient, token: string, input: PhotoUploadInput): Promise<PhotoUploadResult> {
  const warnings: string[] = [];
  const attachments = asRecords(await client.listAttachments(token, input.itemId));
  const photoCount = attachments.filter(isPhotoAttachment).length;
  if (photoCount >= 3) warnings.push(`item already has ${photoCount} photo attachments; consider homebox_cleanup_duplicate_photos or homebox_ensure_primary_photo to avoid duplicates`);

  const resolved = await resolveFileSource(input, client);
  try {
    assertImage(resolved);
    throwIfAborted();
    const knownAttachmentIds = attachmentIds(attachments);
    const uploadResponse = resolved.filePath
      ? await client.uploadAttachment({ token, itemId: input.itemId, filePath: resolved.filePath, fileName: resolved.fileName, contentType: resolved.contentType, primary: true, knownAttachmentIds })
      : await client.uploadAttachment({ token, itemId: input.itemId, fileName: resolved.fileName, base64: resolved.base64 as string, contentType: resolved.contentType, primary: true, knownAttachmentIds });
    const attachment = await resolveUploadedAttachment(client, token, input.itemId, attachments, uploadResponse, resolved);
    return { itemId: input.itemId, primary: true, source: resolved.source, url: resolved.url, fileName: resolved.fileName, contentType: resolved.contentType, contentLength: resolved.contentLength, attachment, warnings };
  } finally {
    await resolved.cleanup?.();
  }
}

function attachmentIds(attachments: JsonObject[]): string[] {
  return attachments.map(readId).filter((id): id is string => Boolean(id));
}

/**
 * Finds the attachment that this upload created. Homebox answers with all attachments of the item, so another upload
 * may have added some of them, even under the same name. Only equal content identifies the file.
 */
async function resolveUploadedAttachment(client: HomeboxClient, token: string, itemId: string, before: JsonObject[], uploadResponse: unknown, photo: ResolvedPhotoSource): Promise<unknown> {
  const response = toRecord(uploadResponse);
  const responseId = readId(response);
  const hasList = Array.isArray(response?.attachments);
  if (!hasList && responseId && responseId !== itemId && (response?.primary !== undefined || response?.mimeType !== undefined || response?.type !== undefined)) {
    return uploadResponse;
  }

  const beforeIds = new Set(attachmentIds(before));
  const current = asRecords(hasList ? response?.attachments : await client.listAttachments(token, itemId));
  const candidateIds: string[] = [];
  for (const attachment of current) {
    const id = readId(attachment);
    if (!id || beforeIds.has(id) || !mayBeStoredAs(attachment, photo.fileName)) continue;
    throwIfAborted();
    candidateIds.push(id);
    const storedHash = await client.hashEntityAttachment(token, itemId, id).catch(() => undefined);
    if (storedHash === await contentHash(client, photo)) return attachment;
  }
  throwIfAborted();
  throw new HomeboxMcpError(
    "homebox",
    `Homebox reported success, but none of the new attachments (${candidateIds.join(", ") || "none"}) could be confirmed as "${photo.fileName}". Another upload may have run at the same time. Check the attachments of the item before you upload the file again.`,
  );
}

async function contentHash(client: HomeboxClient, photo: ResolvedPhotoSource): Promise<string> {
  photo.sha256 ??= photo.filePath ? await client.hashLocalFile(photo.filePath) : sha256Hex(photo.base64 ?? "");
  return photo.sha256;
}

export async function replacePrimaryPhoto(client: HomeboxClient, token: string, input: ReplacePrimaryPhotoInput): Promise<ReplacePrimaryPhotoResult> {
  const deletePrevious = input.deletePreviousPrimary !== false;
  const attachments = asRecords(await client.listAttachments(token, input.itemId));
  const previousPrimaryAttachmentIds = attachments.filter(isPrimaryAttachment).map(readId).filter((id): id is string => Boolean(id));
  const uploaded = await uploadPrimaryPhoto(client, token, { ...input });
  const uploadedId = readId(toRecord(uploaded.attachment));
  const deletedPreviousPrimaryIds: string[] = [];

  if (deletePrevious) {
    for (const id of previousPrimaryAttachmentIds) {
      throwIfAborted();
      if (id === uploadedId) continue;
      await client.deleteAttachment(token, input.itemId, id);
      deletedPreviousPrimaryIds.push(id);
    }
  }

  return { ...uploaded, previousPrimaryAttachmentIds, deletedPreviousPrimaryIds };
}

export function ensurePrimaryPhoto(client: HomeboxClient, token: string, input: EnsurePrimaryPhotoInput): Promise<EnsurePrimaryPhotoResult> {
  return ensurePhoto(client, token, input, true);
}

function ensureItemPhoto(client: HomeboxClient, token: string, itemId: string, item: ItemWorkflowInput): Promise<EnsurePrimaryPhotoResult> {
  return ensurePhoto(
    client,
    token,
    { itemId, imageUrl: item.photoUrl, fileName: item.photoFileName, contentType: item.photoContentType },
    item.photoIsPrimary !== false,
  );
}

async function ensurePhoto(client: HomeboxClient, token: string, input: EnsurePrimaryPhotoInput, primary: boolean): Promise<EnsurePrimaryPhotoResult> {
  const dedupeMode = input.dedupe === false ? "none" : input.dedupeMode ?? "name-and-hash";
  const attachments = asRecords(await client.listAttachments(token, input.itemId));
  const warnings: string[] = [];

  const resolved = await resolveFileSource(input, client);
  try {
    assertImage({ contentType: resolved.contentType, fileName: resolved.fileName });
    const resolvedFile = { fileName: resolved.fileName, contentType: resolved.contentType, contentLength: resolved.contentLength, url: resolved.url };

    let existingId: string | undefined;
    if (dedupeMode !== "none") {
      const photos = attachments.filter(isPhotoAttachment);
      if (dedupeMode === "name" || dedupeMode === "name-and-hash") {
        const candidates = photos.filter((att) => readString(att.title) === resolvedFile.fileName);
        // Versions up to 0.4.0 cleared the title of a reused photo, so untitled photos are compared by content.
        if (dedupeMode === "name-and-hash") candidates.push(...photos.filter((att) => !readString(att.title)));
        for (const att of candidates) {
          throwIfAborted();
          const attId = readId(att);
          if (!attId) continue;
          if (dedupeMode === "name") {
            existingId = attId;
            warnings.push(`reused existing attachment by title: ${resolvedFile.fileName}`);
            break;
          }
          const downloadedHash = await client.hashEntityAttachment(token, input.itemId, attId).catch(() => undefined);
          if (downloadedHash === await contentHash(client, resolved)) {
            existingId = attId;
            warnings.push(`reused existing attachment by ${readString(att.title) ? "title and content hash" : "content hash"}: ${resolvedFile.fileName}`);
            break;
          }
          if (downloadedHash && readString(att.title)) warnings.push(`title matched but content differs: ${resolvedFile.fileName}`);
        }
      }
      if (!existingId && dedupeMode === "hash") {
        const targetHash = await contentHash(client, resolved);
        for (const att of photos) {
          throwIfAborted();
          const attId = readId(att);
          if (!attId) continue;
          const downloadedHash = await client.hashEntityAttachment(token, input.itemId, attId).catch(() => undefined);
          if (!downloadedHash) continue;
          if (downloadedHash === targetHash) {
            existingId = attId;
            warnings.push(`reused existing attachment by content hash: ${att.title ?? attId}`);
            break;
          }
        }
      }
    }

    let resultAttachment: unknown;
    let primaryAttachmentId: string | undefined;
    if (existingId) {
      throwIfAborted();
      const existing = attachments.find((a) => readId(a) === existingId);
      if (!primary) {
        // The photo is already there. It stays the primary photo if it is one.
        const isPrimary = isPrimaryAttachment(existing ?? {});
        return { itemId: input.itemId, primary: isPrimary, source: "existing", ...resolvedFile, attachment: existing, warnings, reused: true, primaryAttachmentId: isPrimary ? existingId : undefined };
      }
      const update = { title: readString(existing?.title) || resolvedFile.fileName, type: "photo", primary: true };
      await client.updateEntityAttachment(token, input.itemId, existingId, update);
      resultAttachment = { ...existing, ...update };
      primaryAttachmentId = existingId;
      if (input.cleanupDuplicates) await cleanupDuplicatePhotos(client, token, { itemId: input.itemId });
      return { itemId: input.itemId, primary: true, source: "existing", url: resolvedFile.url, fileName: resolvedFile.fileName, contentType: resolvedFile.contentType, contentLength: resolvedFile.contentLength, attachment: resultAttachment, warnings, reused: true, primaryAttachmentId };
    }

    throwIfAborted();
    const knownAttachmentIds = attachmentIds(attachments);
    const uploadResponse = resolved.filePath
      ? await client.uploadAttachment({ token, itemId: input.itemId, filePath: resolved.filePath, fileName: resolvedFile.fileName, contentType: resolvedFile.contentType, primary, knownAttachmentIds })
      : await client.uploadAttachment({ token, itemId: input.itemId, fileName: resolvedFile.fileName, base64: resolved.base64 as string, contentType: resolvedFile.contentType, primary, knownAttachmentIds });
    const attachment = await resolveUploadedAttachment(client, token, input.itemId, attachments, uploadResponse, resolved);
    resultAttachment = attachment;
    // Homebox makes the first photo of an item the primary one, even when the upload does not ask for it.
    const isPrimary = primary || isPrimaryAttachment(toRecord(attachment) ?? {});
    primaryAttachmentId = isPrimary ? readId(toRecord(attachment)) : undefined;
    if (input.cleanupDuplicates) await cleanupDuplicatePhotos(client, token, { itemId: input.itemId });
    return { itemId: input.itemId, primary: isPrimary, source: resolved.source, url: resolvedFile.url, fileName: resolvedFile.fileName, contentType: resolvedFile.contentType, contentLength: resolvedFile.contentLength, attachment: resultAttachment, warnings, reused: false, primaryAttachmentId };
  } finally {
    await resolved.cleanup?.();
  }
}

export async function cleanupDuplicatePhotos(client: HomeboxClient, token: string, input: { itemId: string; keepPrimary?: boolean }): Promise<CleanupDuplicatePhotosResult> {
  const keepPrimary = input.keepPrimary !== false;
  const attachments = asRecords(await client.listAttachments(token, input.itemId));
  const photos = attachments.filter(isPhotoAttachment);
  const warnings: string[] = [];
  const deletedAttachmentIds: string[] = [];

  const groups = new Map<string, Array<{ id?: string; title?: string }>>();
  for (const att of photos) {
    const id = readId(att);
    const title = readString(att.title);
    const key = `${title ?? ""}|${readString(att.mimeType) ?? ""}`;
    const list = groups.get(key) ?? [];
    list.push({ id, title });
    groups.set(key, list);
  }

  const primaryIds = photos.filter((p) => isPrimaryAttachment(p)).map(readId).filter((id): id is string => Boolean(id));
  let duplicateGroups = 0;
  for (const [, list] of groups) {
    if (list.length < 2) continue;
    const byHash = new Map<string, Array<{ id?: string; title?: string }>>();
    for (const entry of list) {
      if (!entry.id) continue;
      throwIfAborted();
      const hash = await client.hashEntityAttachment(token, input.itemId, entry.id).catch(() => undefined);
      if (!hash) {
        warnings.push(`could not hash attachment ${entry.id}; keeping it`);
        continue;
      }
      const matches = byHash.get(hash) ?? [];
      matches.push(entry);
      byHash.set(hash, matches);
    }

    for (const [hash, matches] of byHash) {
      if (matches.length < 2) continue;
      duplicateGroups += 1;
      const sorted = keepPrimary ? [...matches].sort((a, b) => {
        const aPrimary = primaryIds.includes(a.id ?? "");
        const bPrimary = primaryIds.includes(b.id ?? "");
        if (aPrimary && !bPrimary) return -1;
        if (!aPrimary && bPrimary) return 1;
        return 0;
      }) : [...matches];
      for (const entry of sorted.slice(1)) {
        if (!entry.id) continue;
        await client.deleteAttachment(token, input.itemId, entry.id);
        deletedAttachmentIds.push(entry.id);
      }
      if (matches.length > 1) warnings.push(`confirmed duplicate photo hash ${hash.slice(0, 12)}… in group`);
    }
  }
  if (duplicateGroups > 0) warnings.push(`found ${duplicateGroups} duplicate photo group(s); deleted ${deletedAttachmentIds.length} duplicate attachment(s)`);
  const remaining = deletedAttachmentIds.length > 0 ? asRecords(await client.listAttachments(token, input.itemId)) : attachments;
  const keptPrimary = remaining.find(isPrimaryAttachment);
  const keptPrimaryAttachmentId = keptPrimary ? readId(keptPrimary) : undefined;

  return { itemId: input.itemId, keptPrimaryAttachmentId, deletedAttachmentIds, duplicateGroups, warnings };
}

export async function upsertItemsBulk(client: HomeboxClient, token: string, input: BulkUpsertInput): Promise<BulkUpsertResult> {
  const dryRun = input.dryRun === true;
  const result: BulkUpsertResult = { dryRun, created: [], updated: [], skipped: [], errors: [] };
  const dedupeBy = input.dedupeBy?.length ? input.dedupeBy : DEDUPE_KEYS_BY_STRENGTH;
  const identities = input.items.map(itemIdentity);
  const claimedIds = new Set<string>();
  const lookups: WorkflowLookups = {};

  for (const [index, item] of input.items.entries()) {
    throwIfAborted();
    const fullItem: ItemWorkflowInput = {
      ...item,
      locationId: item.locationId ?? (item.locationName ? undefined : input.locationId),
      locationOverrideId: item.locationOverrideId ?? input.locationOverrideId,
      locationName: item.locationName ?? input.locationName,
      createMissingTags: item.createMissingTags ?? input.createMissingTags,
      createMissingLocation: item.createMissingLocation ?? input.createMissingLocation,
      dryRun,
    };
    try {
      const duplicateOf = identities.slice(0, index).findIndex((earlier) => matchIdentity(identities[index], earlier, dedupeBy) !== undefined);
      if (duplicateOf >= 0) {
        throw new HomeboxMcpError("validation", `Entry ${index} describes the same item as entry ${duplicateOf} of this call, so nothing was written for it. Merge both entries or give each its own externalAssetId.`);
      }

      const { existing, warnings } = await findExistingItem(client, token, identities[index], dedupeBy, claimedIds);
      if (existing) claimedIds.add(existing.itemId);
      const prepared = await prepareItem(client, token, fullItem, lookups);
      warnings.push(...(prepared.warnings ?? []));
      const warningOutput = warnings.length > 0 ? { warnings } : {};
      const current = existing ? await client.getEntity(token, existing.itemId) : undefined;
      if (current && input.tagMode !== "replace") keepCurrentTags(prepared.payload, current);
      if (dryRun) {
        (existing ? result.updated : result.created).push({ index, matchedBy: existing?.matchedBy, itemId: existing?.itemId, payload: prepared.payload, tags: prepared.tags, location: prepared.location, ...warningOutput });
        continue;
      }

      if (existing && current) {
        const updated = await client.putEntity(token, existing.itemId, mergeEntityForPut(current, prepared.payload));
        const photo = await uploadBulkPhoto(client, token, existing.itemId, fullItem);
        result.updated.push({ index, itemId: existing.itemId, matchedBy: existing.matchedBy, item: updated, ...warningOutput, ...photo });
        if (photo.photoStatus === "failed") result.errors.push({ index, name: item.name, stage: "photo", itemId: existing.itemId, error: photo.photoError });
      } else {
        const { itemId, item: created, detailsError } = await createEntityWithExtras(client, token, prepared.payload);
        claimedIds.add(itemId);
        const photo = await uploadBulkPhoto(client, token, itemId, fullItem);
        result.created.push({ index, itemId, item: created, ...warningOutput, ...photo });
        if (detailsError) result.errors.push({ index, name: fullItem.name, stage: "details", itemId, error: detailsError });
        if (photo.photoStatus === "failed") result.errors.push({ index, name: fullItem.name, stage: "photo", itemId, error: photo.photoError });
      }
    } catch (error) {
      result.errors.push({ index, name: item.name, error: toSafeError(error) });
    }
  }

  return result;
}

/** A tag update replaces all tags of the entity, so the current ones must be sent along to keep them. */
function keepCurrentTags(payload: JsonObject, current: JsonObject): void {
  if (!Array.isArray(payload.tagIds)) return;
  const currentIds = asRecords(current.tags).map(readId).filter((id): id is string => Boolean(id));
  payload.tagIds = [...new Set([...currentIds, ...payload.tagIds])];
}

async function uploadBulkPhoto(
  client: HomeboxClient,
  token: string,
  itemId: string,
  item: ItemWorkflowInput,
): Promise<{ photo?: unknown; photoStatus: "uploaded" | "failed" | "skipped"; photoError?: unknown }> {
  if (!item.photoUrl) return { photoStatus: "skipped" };
  try {
    const photo = await ensureItemPhoto(client, token, itemId, item);
    return { photo, photoStatus: "uploaded" };
  } catch (error) {
    return { photoStatus: "failed", photoError: toSafeError(error) };
  }
}

function buildItemPayload(input: ItemWorkflowInput, tagIds: string[]): JsonObject {
  const body: JsonObject = { ...input.body };
  setDefined(body, "name", input.name);
  setDefined(body, "description", input.description);
  setDefined(body, "quantity", input.quantity);
  setDefined(body, "insured", input.insured);
  setDefined(body, "archived", input.archived);
  setDefined(body, "assetId", input.assetId);
  setDefined(body, "serialNumber", input.serialNumber);
  setDefined(body, "modelNumber", input.modelNumber);
  setDefined(body, "manufacturer", input.manufacturer);
  setDefined(body, "lifetimeWarranty", input.lifetimeWarranty);
  setDefined(body, "warrantyExpires", input.warrantyExpires);
  setDefined(body, "warrantyDetails", input.warrantyDetails);
  setDefined(body, "purchaseDate", input.purchaseDate ?? input.purchaseTime);
  setDefined(body, "purchasePrice", input.purchasePrice);
  setDefined(body, "purchaseFrom", input.purchaseFrom);
  setDefined(body, "soldDate", input.soldDate ?? input.soldTime);
  setDefined(body, "soldTo", input.soldTo);
  setDefined(body, "soldPrice", input.soldPrice);
  setDefined(body, "soldNotes", input.soldNotes);
  setDefined(body, "notes", input.notes);
  setDefined(body, "locationId", input.locationOverrideId);
  if (tagIds.length > 0) body.tagIds = tagIds;

  const fields = workflowFields(input);
  if (fields.length > 0) body.fields = mergeFields(Array.isArray(body.fields) ? body.fields : [], fields);
  return body;
}

async function findExistingItem(
  client: HomeboxClient,
  token: string,
  identity: ItemIdentity,
  dedupeBy: DedupeKey[],
  claimedIds: Set<string>,
): Promise<{ existing?: { itemId: string; matchedBy: DedupeKey }; warnings: string[] }> {
  const warnings: string[] = [];
  for (const searchBy of DEDUPE_KEYS_BY_STRENGTH) {
    const value = identity[searchBy];
    if (!value || !dedupeBy.includes(searchBy)) continue;
    const found = await listAllItems(client, token, searchBy === "name" ? { q: nameQuery(value) } : { includeArchived: true, fields: [`${externalFieldName(searchBy)}=${value}`] });

    const matches: Array<{ itemId: string; matchedBy: DedupeKey }> = [];
    for (const [itemId, summary] of found) {
      if (claimedIds.has(itemId)) continue;
      if (searchBy !== "externalAssetId" && key(readName(summary)) !== key(identity.name)) {
        if (searchBy === "orderId" && !identity.externalAssetId) {
          warnings.push(`Order ID '${value}' is also used by '${readName(summary)}' (${itemId}). The name differs, so this entry is treated as a new item.`);
        }
        continue;
      }
      throwIfAborted();
      // List results carry no custom fields, so identifiers can only be compared on the full entity.
      const candidate = entityIdentity(await client.getEntity(token, itemId));
      const matchedBy = matchIdentity(identity, candidate, dedupeBy);
      if (matchedBy === "name" && isIdentifiedOnlyByOthers(candidate, identity)) {
        warnings.push(`'${identity.name}' is also the name of ${itemId}, which has ${describeIdentifiers(candidate)}. This entry has no matching identifier, so it is treated as a new item. To update that item, add its identifier to the entry or use its item ID.`);
        continue;
      }
      if (matchedBy) matches.push({ itemId, matchedBy });
    }
    if (matches.length > 1) throw new HomeboxMcpError("validation", `Multiple entities match ${externalFieldName(searchBy)} '${value}'. Resolve duplicates before upserting.`);
    if (matches[0]) return { existing: matches[0], warnings: [] };
  }
  return { warnings };
}

/** Reads every page, because the item that matches exactly can be behind any number of similar ones. */
async function listAllItems(client: HomeboxClient, token: string, filter: { q?: string; includeArchived?: boolean; fields?: string[] }): Promise<Map<string, JsonObject>> {
  const pageSize = 500;
  const found = new Map<string, JsonObject>();
  for (let page = 1; ; page += 1) {
    throwIfAborted();
    // Oldest first, so an item created meanwhile is added at the end and does not move others between pages.
    const response = await client.listEntities(token, { ...filter, page, pageSize, isLocation: false, orderBy: "createdAt", orderDirection: "asc" });
    const records = asRecords(response);
    const known = found.size;
    for (const record of records) {
      const itemId = readId(record);
      if (itemId) found.set(itemId, record);
    }
    const total = toRecord(response)?.total;
    if (found.size === known || (typeof total === "number" ? found.size >= total : records.length < pageSize)) return found;
  }
}

/** In a Homebox search a double quote starts a phrase and a leading # looks up an asset ID. */
function nameQuery(name: string): string {
  return name.replaceAll("\"", " ").replace(/^[\s#]+/, "").trim();
}

/** True when the item has external identifiers, but none of them is in the entry. */
function isIdentifiedOnlyByOthers(item: ItemIdentity, entry: ItemIdentity): boolean {
  const identifiers = (["externalAssetId", "orderId"] as const).filter((name) => item[name] !== undefined);
  return identifiers.length > 0 && identifiers.every((name) => item[name] !== entry[name]);
}

function describeIdentifiers(item: ItemIdentity): string {
  return (["externalAssetId", "orderId"] as const).filter((name) => item[name] !== undefined).map((name) => `${externalFieldName(name)} '${item[name]}'`).join(" and ");
}

/** Returns the strongest key shared by both identities. A contradicting stronger identifier always rules out a weaker match. */
function matchIdentity(left: ItemIdentity, right: ItemIdentity, dedupeBy: DedupeKey[]): DedupeKey | undefined {
  const same = (name: DedupeKey): boolean => left[name] !== undefined && left[name] === right[name];
  const conflicting = (name: DedupeKey): boolean => left[name] !== undefined && right[name] !== undefined && left[name] !== right[name];

  if (same("externalAssetId") && dedupeBy.includes("externalAssetId")) return "externalAssetId";
  if (conflicting("externalAssetId") || key(left.name) !== key(right.name)) return undefined;
  if (same("orderId") && dedupeBy.includes("orderId")) return "orderId";
  if (conflicting("orderId") && !same("externalAssetId")) return undefined;
  return dedupeBy.includes("name") ? "name" : undefined;
}

function itemIdentity(input: ItemWorkflowInput): ItemIdentity {
  return { externalAssetId: clean(input.externalAssetId), orderId: clean(input.orderId), name: clean(input.name) };
}

function entityIdentity(entity: JsonObject): ItemIdentity {
  const fields = asRecords(entity.fields);
  const fieldText = (name: DedupeKey): string | undefined =>
    clean(readString(fields.find((field) => key(readName(field)) === key(externalFieldName(name)))?.textValue));
  return { externalAssetId: fieldText("externalAssetId"), orderId: fieldText("orderId"), name: clean(readName(entity)) };
}

function workflowFields(input: ItemWorkflowInput): JsonObject[] {
  const fields = [
    textField("External Source", input.externalSource),
    textField("External Asset ID", input.externalAssetId),
    textField("Order ID", input.orderId),
    textField("Source URL", input.sourceUrls?.join("\n")),
    textField("Photo URL", input.photoUrl),
  ].filter((field): field is JsonObject => Boolean(field));

  for (const [name, value] of Object.entries(input.customFields ?? {})) {
    const field = customField(name, value);
    if (field) fields.push(field);
  }
  return fields;
}

function mergeFields(existing: unknown[], incoming: JsonObject[]): unknown[] {
  const names = new Set(incoming.map((field) => key(readName(field))).filter(Boolean));
  return [...existing.filter((field) => !names.has(key(readName(toRecord(field) ?? {})))), ...incoming];
}

function textField(name: string, value: unknown): JsonObject | undefined {
  const textValue = valueToText(value);
  return textValue === undefined ? undefined : { type: "text", name, textValue };
}

function customField(name: string, value: FieldValue): JsonObject | undefined {
  if (value === undefined || value === null) return undefined;
  const text = valueToText(value);
  return text ? { type: "text", name, textValue: text } : undefined;
}

function valueToText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = Array.isArray(value) ? value.join("\n") : String(value);
  const trimmed = text.trim();
  return trimmed ? trimmed : undefined;
}

function externalFieldName(keyName: DedupeKey): string {
  if (keyName === "externalAssetId") return "External Asset ID";
  if (keyName === "orderId") return "Order ID";
  return "Name";
}

const IMAGE_CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function assertImage(file: { contentType?: string; fileName?: string }): void {
  const ct = file.contentType?.toLowerCase().split(";")[0].trim();
  if (!ct) return;
  if (ct === "text/html" || ct === "application/xhtml+xml") {
    throw new HomeboxMcpError("validation", `photoUrl is not a direct image URL; got ${ct}. The URL must point to an image file (image/jpeg, image/png, image/webp), not a product page. Store product page URLs in sourceUrls/notes instead.`);
  }
  if (!IMAGE_CONTENT_TYPES.has(ct)) {
    throw new HomeboxMcpError("validation", `photoUrl returned unsupported Content-Type ${ct}. Must be image/jpeg, image/png or image/webp.`);
  }
}

function isPrimaryAttachment(attachment: JsonObject): boolean {
  return attachment.primary === true || attachment.isPrimary === true;
}

function isPhotoAttachment(attachment: JsonObject): boolean {
  const type = readString(attachment.type);
  const mimeType = readString(attachment.mimeType);
  return type === "photo" || Boolean(mimeType?.startsWith("image/"));
}

function sha256Hex(base64: string): string {
  return createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
}

function sameParent(location: JsonObject, parentId?: string): boolean {
  const actualParentId = readString(location.parentId) ?? readString(toRecord(location.parent)?.id);
  return parentId ? actualParentId === parentId : !actualParentId;
}

function splitLocationPath(value: string): string[] {
  return value.split(/[/>]/g).map((part) => part.trim()).filter(Boolean);
}

function uniqueNames(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const name = clean(value);
    if (!name || seen.has(key(name))) continue;
    seen.add(key(name));
    out.push(name);
  }
  return out;
}

function asRecords(value: unknown): JsonObject[] {
  if (Array.isArray(value)) return value.map(toRecord).filter((record): record is JsonObject => Boolean(record));
  const record = toRecord(value);
  if (!record) return [];
  for (const keyName of ["items", "data", "locations", "tags", "attachments"]) {
    const nested = record[keyName];
    if (Array.isArray(nested)) return nested.map(toRecord).filter((item): item is JsonObject => Boolean(item));
  }
  return [];
}

function toRecord(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function readId(value: JsonObject | undefined): string | undefined {
  return readString(value?.id) ?? readString(value?._id) ?? readString(value?.uuid);
}

function readName(value: JsonObject | undefined): string {
  return readString(value?.name) ?? readString(value?.title) ?? "";
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
}

function setDefined(target: JsonObject, name: string, value: unknown): void {
  if (value !== undefined) target[name] = value;
}

function key(value: string | undefined): string {
  return clean(value)?.toLocaleLowerCase() ?? "";
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
