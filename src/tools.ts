// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";

import { HomeboxMcpError } from "./errors.js";
import { ToolRegistrar, type ToolState, defaultSessionToken } from "./tool-registrar.js";
import { registerAdminTools } from "./tools-admin.js";
import { registerInventoryTools } from "./tools-inventory.js";

export function registerHomeboxTools(server: McpServer, state: ToolState): void {
  const tools = new ToolRegistrar(server, state);
  registerInventoryTools(tools);
  registerAdminTools(tools);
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
      if (!token) throw new HomeboxMcpError("auth", "No authenticated session for resource read. Use homebox_download_attachment instead.");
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
