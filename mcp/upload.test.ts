import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ToolContext } from "./server.ts";
import { readUploadable } from "./upload.ts";

it("can upload artifacts but cannot publish credentials, outside files or oversized files", () => {
  const root = mkdtempSync(join(tmpdir(), "upload-"));
  const dir = join(root, "repo");
  const secretDir = join(dir, "private");
  const ctx = { tmpdir: dir, secretDenyPaths: [secretDir], toolState: { repos: new Map() } } as ToolContext;
  try {
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(join(dir, ".git"));
    const file = join(dir, "screenshot");
    writeFileSync(file, "image");
    expect(readUploadable(ctx, file).toString()).toBe("image");
    const outside = join(root, "outside");
    for (const denied of [outside, join(dir, ".git/config"), join(secretDir, "data")]) {
      writeFileSync(denied, "secret");
      expect(() => readUploadable(ctx, denied)).toThrow(/only accepts/);
    }
    symlinkSync(outside, join(dir, "symlink"));
    linkSync(outside, join(dir, "hardlink"));
    expect(() => readUploadable(ctx, join(dir, "symlink"))).toThrow(/only accepts/);
    expect(() => readUploadable(ctx, join(dir, "hardlink"))).toThrow(/one link/);
    truncateSync(file, 10 * 1024 * 1024 + 1);
    expect(() => readUploadable(ctx, file)).toThrow(/10MB/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
