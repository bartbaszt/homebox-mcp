import { describe, expect, it } from "vitest";

import { toSafeError } from "../../src/errors.js";

describe("filesystem errors", () => {
  it.each<[code: string, kind: "validation" | "io", message: RegExp]>([
    ["ENOENT", "validation", /was not found/],
    ["ENOTDIR", "validation", /parent segment is not a directory/],
    ["EISDIR", "validation", /not a directory/],
    ["ELOOP", "validation", /symbolic links/],
    ["ENAMETOOLONG", "validation", /too long/],
    ["ERR_FS_FILE_TOO_LARGE", "validation", /exceeds the supported filesystem size/],
    ["EACCES", "io", /filesystem permissions/],
    ["EPERM", "io", /filesystem permissions/],
    ["EMFILE", "io", /file-handle limit/],
    ["ENFILE", "io", /file-handle limit/],
    ["EBUSY", "io", /busy/],
    ["EIO", "io", /I\/O failed/],
    ["ENOSPC", "io", /unavailable or read-only/],
    ["EDQUOT", "io", /unavailable or read-only/],
    ["EROFS", "io", /unavailable or read-only/],
  ])("maps %s to a %s message without the path", (code, kind, message) => {
    const path = "C:\\private\\photo.jpg";

    const safe = toSafeError(Object.assign(new Error(`${code}: ${path}`), { code, path }));

    expect(safe).toEqual({ kind, message: expect.stringMatching(message) as string });
    expect(safe.message).not.toContain(path);
  });
});
