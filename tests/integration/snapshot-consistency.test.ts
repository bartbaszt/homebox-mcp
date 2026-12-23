import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";

describe("local file snapshots", () => {
  it("detects a same-size source modification", async () => {
    const root = await mkdtemp(join(tmpdir(), "homebox-snapshot-"));
    try {
      const source = join(root, "source.bin");
      await writeFile(source, Buffer.alloc(32 * 1024 * 1024, 0x41));
      const client = new HomeboxClient("http://127.0.0.1:1", 5_000, 64 * 1024 * 1024, 1024 * 1024, root);
      const pending = client.createLocalFileSnapshot("source.bin");

      const handle = await open(source, "r+");
      let done = false;
      const writer = (async () => {
        let value = 0;
        while (!done) await handle.write(Buffer.from([value++ % 256]), 0, 1, 0);
        await handle.close();
      })();

      try {
        await expect(pending).rejects.toThrow(/changed while it was being snapshotted/);
      } finally {
        done = true;
        await writer;
      }
      await client.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
