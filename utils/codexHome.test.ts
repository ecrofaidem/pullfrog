import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSubscriptionRunDir } from "./codexHome.ts";

it.runIf(process.getuid?.() !== 0)("creates separate private run directories and rejects a symlink parent", () => {
  const home = mkdtempSync(join(tmpdir(), "pullfrog-auth-"));
  try {
    const first = createSubscriptionRunDir(home);
    const second = createSubscriptionRunDir(home);
    expect(first).not.toBe(second);
    for (const path of [first, second]) expect(statSync(path).mode & 0o777).toBe(0o700);
    symlinkSync(first, join(home, "redirect"));
    expect(() => createSubscriptionRunDir(join(home, "redirect"))).toThrow("must be a directory");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
