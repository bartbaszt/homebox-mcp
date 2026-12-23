// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { parentPort } from "node:worker_threads";

import convertHeic from "heic-convert";

parentPort?.on("message", (message: { heic: Uint8Array }) => void convertMessage(message));

async function convertMessage(message: { heic: Uint8Array }): Promise<void> {
  try {
    const jpeg = await convertHeic({ buffer: message.heic, format: "JPEG", quality: 0.92 });
    parentPort?.postMessage({ jpeg });
  } catch (error) {
    parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
}
