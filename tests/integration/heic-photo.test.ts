import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";

const FIXTURE_ROOT = resolve("tests/fixtures/heic");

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
    expect(photo.contentLength).toBeGreaterThan(0);
    expectJpeg(photo.base64);
  });

  it("converts a base64 HEIC photo to JPEG", async () => {
    const heic = await readFile(join(FIXTURE_ROOT, "flat-64.heic"));
    const photo = await client().validateBase64Photo(heic.toString("base64"), "flat.heic", "image/heif");

    expect(photo.contentType).toBe("image/jpeg");
    expectJpeg(photo.base64);
  });
});
