// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { AsyncLocalStorage } from "node:async_hooks";

import type { ResultMode } from "./config.js";
import { HomeboxMcpError } from "./errors.js";

const storage = new AsyncLocalStorage<AbortSignal | undefined>();
const resultModeStorage = new AsyncLocalStorage<ResultMode>();
const collectionStorage = new AsyncLocalStorage<string | undefined>();

export function runWithRequestSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return storage.run(signal, fn);
}

export function requestSignal(): AbortSignal | undefined {
  return storage.getStore();
}

export function throwIfAborted(): void {
  if (storage.getStore()?.aborted) throw new HomeboxMcpError("network", "Operation was cancelled");
}

export function runWithResultMode<T>(mode: ResultMode | undefined, fn: () => T): T {
  return resultModeStorage.run(mode ?? "structured", fn);
}

export function currentResultMode(): ResultMode {
  return resultModeStorage.getStore() ?? "structured";
}

/** Homebox requests made inside `fn` act on this collection. Undefined means the default collection of the user. */
export function runWithCollection<T>(collectionId: string | undefined, fn: () => T): T {
  return collectionStorage.run(collectionId, fn);
}

export function currentCollection(): string | undefined {
  return collectionStorage.getStore();
}
