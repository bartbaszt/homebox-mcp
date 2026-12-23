import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";

let localRoot: string;

beforeEach(async () => {
  localRoot = await mkdtemp(join(tmpdir(), "homebox-temp-files-"));
});

afterEach(async () => {
  await rm(localRoot, { recursive: true, force: true });
});

describe("private temporary files", () => {
  it("never removes user files, even when local writes are disabled", async () => {
    const base = join(localRoot, ".homebox-mcp-tmp");
    const staleDir = join(base, "instance-stale");
    const freshDir = join(base, "instance-fresh");
    await mkdir(staleDir, { recursive: true });
    await mkdir(freshDir, { recursive: true });
    await writeFile(join(staleDir, "download.part"), "old");
    await writeFile(join(freshDir, "download.part"), "new");
    await writeFile(join(base, "notes.txt"), "user");
    await writeFile(join(localRoot, "keep.txt"), "user");
    await writeFile(join(localRoot, ".homebox-mcp-snapshot-user"), "user");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(staleDir, old, old);

    const client = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, localRoot, false, false);
    expect(await client.cleanupStaleTemporaryFiles()).toBe(1);

    await expect(readFile(join(staleDir, "download.part"))).rejects.toBeDefined();
    await expect(readFile(join(freshDir, "download.part"), "utf8")).resolves.toBe("new");
    await expect(readFile(join(base, "notes.txt"), "utf8")).resolves.toBe("user");
    await expect(readFile(join(localRoot, "keep.txt"), "utf8")).resolves.toBe("user");
    await expect(readFile(join(localRoot, ".homebox-mcp-snapshot-user"), "utf8")).resolves.toBe("user");
  });

  it("keeps concurrent instances isolated in a shared root", async () => {
    await writeFile(join(localRoot, "source.bin"), "shared source");
    const first = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, localRoot);
    const second = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, localRoot);

    const snapshotA = await first.createLocalFileSnapshot("source.bin");
    const snapshotB = await second.createLocalFileSnapshot("source.bin");
    expect(snapshotA.filePath).not.toBe(snapshotB.filePath);
    await expect(readFile(snapshotA.filePath, "utf8")).resolves.toBe("shared source");
    await expect(readFile(snapshotB.filePath, "utf8")).resolves.toBe("shared source");

    expect(await first.cleanupStaleTemporaryFiles()).toBe(0);
    await first.close();
    await expect(readFile(snapshotA.filePath)).rejects.toBeDefined();
    await expect(readFile(snapshotB.filePath, "utf8")).resolves.toBe("shared source");

    await second.close();
  });
});
