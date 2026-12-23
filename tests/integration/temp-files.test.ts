import type { FileHandle } from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { startMockHomebox } from "../support/mock-homebox.js";

const opened = vi.hoisted(() => [] as FileHandle[]);

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      opened.push(handle);
      return handle;
    },
  };
});

const HOURS_48 = 48 * 60 * 60 * 1000;

let base: string;
let localRoot: string;
let systemTemp: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "homebox-temp-files-"));
  localRoot = join(base, "root");
  systemTemp = join(base, "tmp");
  await mkdir(localRoot);
  await mkdir(systemTemp);
  useSystemTemp(systemTemp);
  opened.length = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

describe("private temporary files", () => {
  it("never removes user files, even when local writes are disabled", async () => {
    const tempBase = join(localRoot, ".homebox-mcp-tmp");
    const staleDir = join(tempBase, "instance-stale");
    const freshDir = join(tempBase, "instance-fresh");
    await mkdir(staleDir, { recursive: true });
    await mkdir(freshDir, { recursive: true });
    await writeFile(join(staleDir, "download.part"), "old");
    await writeFile(join(freshDir, "download.part"), "new");
    await writeFile(join(tempBase, "notes.txt"), "user");
    await writeFile(join(localRoot, "keep.txt"), "user");
    await writeFile(join(localRoot, ".homebox-mcp-snapshot-user"), "user");
    await makeStale(staleDir);

    const client = createClient({ allowLocalWrites: false });
    expect(await client.cleanupStaleTemporaryFiles()).toBe(1);

    await expect(readFile(join(staleDir, "download.part"))).rejects.toBeDefined();
    await expect(readFile(join(freshDir, "download.part"), "utf8")).resolves.toBe("new");
    await expect(readFile(join(tempBase, "notes.txt"), "utf8")).resolves.toBe("user");
    await expect(readFile(join(localRoot, "keep.txt"), "utf8")).resolves.toBe("user");
    await expect(readFile(join(localRoot, ".homebox-mcp-snapshot-user"), "utf8")).resolves.toBe("user");
  });

  it("removes only stale snapshot directories from the system temporary directory", async () => {
    const stale = join(systemTemp, "homebox-mcp-snapshot-stale");
    const fresh = join(systemTemp, "homebox-mcp-snapshot-fresh");
    const foreign = join(systemTemp, "another-program");
    for (const directory of [stale, fresh, foreign]) await mkdir(directory);
    await makeStale(stale);
    await makeStale(foreign);

    expect(await createClient().cleanupStaleTemporaryFiles()).toBe(1);

    expect((await readdir(systemTemp)).sort()).toEqual(["another-program", "homebox-mcp-snapshot-fresh"]);
  });

  it("keeps concurrent instances isolated in a shared root", async () => {
    await writeFile(join(localRoot, "source.bin"), "shared source");
    const first = createClient();
    const second = createClient();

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
    expect(await readdir(systemTemp)).toEqual([]);
  });

  it("creates snapshots without writing to the local file root", async () => {
    await blockTempDirectoryInRoot();
    await writeFile(join(localRoot, "source.bin"), "read-only source");
    const client = createClient();

    const snapshot = await client.createLocalFileSnapshot("source.bin");

    expect(dirname(dirname(snapshot.filePath))).not.toBe(localRoot);
    await expect(readFile(snapshot.filePath, "utf8")).resolves.toBe("read-only source");
    await expect(client.hashLocalFile(snapshot.filePath)).resolves.toMatch(/^[0-9a-f]{64}$/);
    expect((await readdir(localRoot)).sort()).toEqual([".homebox-mcp-tmp", "source.bin"]);

    await snapshot.cleanup();
    expect(await readdir(systemTemp)).toEqual([]);
    expectAllHandlesClosed();
  });

  it("does not let a snapshot path escape its client or its lifetime", async () => {
    await writeFile(join(localRoot, "source.bin"), "private");
    const owner = createClient();
    const other = createClient();
    const snapshot = await owner.createLocalFileSnapshot("source.bin");

    await expect(other.hashLocalFile(snapshot.filePath)).rejects.toThrow("HOMEBOX_MCP_LOCAL_FILE_ROOT");
    await snapshot.cleanup();
    await mkdir(dirname(snapshot.filePath));
    await writeFile(snapshot.filePath, "planted later");
    await expect(owner.hashLocalFile(snapshot.filePath)).rejects.toThrow("HOMEBOX_MCP_LOCAL_FILE_ROOT");
  });

  it("explains an unusable system temporary directory and closes the source file", async () => {
    await writeFile(join(localRoot, "source.bin"), "content");
    const notADirectory = join(base, "file");
    await writeFile(notADirectory, "");
    useSystemTemp(notADirectory);

    await expect(createClient().createLocalFileSnapshot("source.bin")).rejects.toThrow(
      /Could not create a private temporary copy of the file \(\w+\)\. The system temporary directory/,
    );

    expect(opened.length).toBeGreaterThan(0);
    expectAllHandlesClosed();
  });

  it("saves downloads after another instance removed its temporary directory", async () => {
    const homebox = await startMockHomebox((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end("file content");
    });
    try {
      const client = createClient({ url: homebox.url });
      await client.downloadEntityAttachmentToFile("Bearer token", "entity-1", "att-1", { saveTo: "first.txt" });
      await rm(join(localRoot, ".homebox-mcp-tmp"), { recursive: true });

      await client.downloadEntityAttachmentToFile("Bearer token", "entity-1", "att-1", { saveTo: "second.txt" });

      await expect(readFile(join(localRoot, "second.txt"), "utf8")).resolves.toBe("file content");
      await client.close();
    } finally {
      await homebox.close();
    }
  });

  it("says that downloads need a writable local file root", async () => {
    await blockTempDirectoryInRoot();
    const homebox = await startMockHomebox((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" }).end("file content");
    });
    try {
      const client = createClient({ url: homebox.url });
      await expect(client.downloadEntityAttachmentToFile("Bearer token", "entity-1", "att-1", { saveTo: "file.txt" })).rejects.toThrow(
        /Could not create the download file \(\w+\)\. saveTo and saveDirectory need a writable HOMEBOX_MCP_LOCAL_FILE_ROOT/,
      );
    } finally {
      await homebox.close();
    }
  });
});

function createClient(options: { url?: string; allowLocalWrites?: boolean } = {}): HomeboxClient {
  return new HomeboxClient(options.url ?? "http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, localRoot, false, options.allowLocalWrites ?? true);
}

/** `os.tmpdir()` reads TMPDIR on POSIX and TEMP or TMP on Windows. */
function useSystemTemp(directory: string): void {
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, directory);
}

/** Has the same effect as a read-only mount: the server cannot create its directory under the root. */
async function blockTempDirectoryInRoot(): Promise<void> {
  await writeFile(join(localRoot, ".homebox-mcp-tmp"), "");
}

async function makeStale(directory: string): Promise<void> {
  const old = new Date(Date.now() - HOURS_48);
  await utimes(directory, old, old);
}

function expectAllHandlesClosed(): void {
  expect(opened.map((handle) => handle.fd)).toEqual(opened.map(() => -1));
}
