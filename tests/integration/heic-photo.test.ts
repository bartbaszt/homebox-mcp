import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";
import { HomeboxClient } from "../../src/homebox-client.js";

const FIXTURE_ROOT = resolve("tests/fixtures/heic");
let tempRoot: string | undefined;

afterEach(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

function client(): HomeboxClient {
  return new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, FIXTURE_ROOT);
}

function expectJpeg(base64: string): void {
  const bytes = Buffer.from(base64, "base64");
  expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
}

describe("HEIC photo normalization", () => {
  it("converts a local HEIC photo to JPEG", async () => {
    const photo = await client().readLocalPhotoFile("flat-64.heic", "flat.heic", "image/heic");

    expect(photo.contentType).toBe("image/jpeg");
    expect(photo.fileName).toBe("flat.jpg");
    expect(photo.contentLength).toBeGreaterThan(0);
    expectJpeg(photo.base64);
  });

  it("converts a base64 HEIC photo to JPEG", async () => {
    const heic = await readFile(join(FIXTURE_ROOT, "flat-64.heic"));
    const photo = await client().validateBase64Photo(heic.toString("base64"), "flat.heic", "image/heif");

    expect(photo.contentType).toBe("image/jpeg");
    expect(photo.fileName).toBe("flat.jpg");
    expectJpeg(photo.base64);

    const uppercase = await client().validateBase64Photo(heic.toString("base64"), "FLAT.HEIC", "image/heic");
    expect(uppercase.fileName).toBe("FLAT.jpg");
    const extensionless = await client().validateBase64Photo(heic.toString("base64"), "flat", "image/heic");
    expect(extensionless.fileName).toBe("flat.jpg");
  });

  it("rejects a HEIC image over the pixel limit before decoding", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "homebox-heic-"));
    await writeFile(join(tempRoot, "huge.heic"), fakeHeic(200, 200));
    const limited = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, tempRoot, false, true, 100);

    await expect(limited.readLocalPhotoFile("huge.heic")).rejects.toThrow(/MAX_IMAGE_PIXELS/);
  });

  it("rejects HEIC without readable dimensions", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "homebox-heic-"));
    await writeFile(join(tempRoot, "no-ispe.heic"), fakeHeic());

    const noIspe = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, tempRoot);
    await expect(noIspe.readLocalPhotoFile("no-ispe.heic")).rejects.toThrow(/dimensions could not be read/);
  });

  it.each([
    ["thousands of nested boxes", Buffer.concat([fakeHeic(), nestedBoxes(20_000)])],
    ["a box whose 64-bit size is cut off", Buffer.concat([fakeHeic(), u32(1), Buffer.from("free")])],
  ])("rejects a HEIC file with %s as invalid input", async (_case, content) => {
    await expect(client().validateBase64Photo(content.toString("base64"), "crafted.heic", "image/heic")).rejects.toThrow(/dimensions could not be read/);
  });

  it("times out a conversion in its worker", async () => {
    const fastTimeout = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, FIXTURE_ROOT, false, true, 40_000_000, 1, 1);

    await expect(fastTimeout.readLocalPhotoFile("flat-64.heic")).rejects.toThrow(/timed out/);
  });

  it("reads HEIC limits from the environment", () => {
    const base = { HOMEBOX_BASE_URL: "http://127.0.0.1:1", HOMEBOX_MCP_TRANSPORT: "stdio" } as NodeJS.ProcessEnv;

    expect(loadConfig(base)).toMatchObject({ maxImagePixels: 40_000_000, heicConcurrency: 1, heicTimeoutMs: 30_000 });
    expect(loadConfig({ ...base, HOMEBOX_MCP_MAX_IMAGE_PIXELS: "1000", HOMEBOX_MCP_HEIC_CONCURRENCY: "2", HOMEBOX_MCP_HEIC_TIMEOUT_MS: "500" }))
      .toMatchObject({ maxImagePixels: 1000, heicConcurrency: 2, heicTimeoutMs: 500 });
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_HEIC_CONCURRENCY: "5" })).toThrow(/HEIC_CONCURRENCY/);
  });
});

function fakeHeic(width?: number, height?: number): Buffer {
  const ftyp = box("ftyp", Buffer.concat([Buffer.from("heic"), u32(0), Buffer.from("mif1")]));
  if (width === undefined || height === undefined) return ftyp;
  const ispe = box("ispe", Buffer.concat([Buffer.alloc(4), u32(width), u32(height)]));
  return Buffer.concat([ftyp, box("meta", Buffer.concat([Buffer.alloc(4), box("iprp", box("ipco", ispe))]))]);
}

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, payload]);
}

function nestedBoxes(depth: number): Buffer {
  const boxes = Buffer.alloc(depth * 8);
  for (let level = 0; level < depth; level += 1) {
    boxes.writeUInt32BE((depth - level) * 8, level * 8);
    boxes.write("iprp", level * 8 + 4, "ascii");
  }
  return boxes;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}
