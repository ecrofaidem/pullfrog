import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installFromNpmTarball } from "./install.ts";

// Only skip the wall-clock backoff. Keep the real retry and concurrent request handling.
vi.mock("yes", async importOriginal => {
  const yes = await importOriginal<typeof import("yes")>();
  return { ...yes, query: (options: Parameters<typeof yes.query>[0]) => yes.query({ ...options, retry: [0] }) };
});

let dir: string;
const pkg = { packageName: "@test/tool", executablePath: "bin", version: "1.0.0", installDependencies: true };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tool-install-"));
  vi.stubEnv("PULLFROG_TEMP_DIR", dir);
  vi.stubEnv("NPM_EXECPATH", join(dir, "npm-cli.js"));
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "fake-token");
  vi.stubEnv("GITHUB_ENV", "command-file");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it("installs a shared CLI once, with optional binaries and without runner credentials", async () => {
  mkdirSync(join(dir, "package"));
  writeFileSync(join(dir, "package/bin"), "stub");
  const tgz = execFileSync("tar", ["-czf", "-", "-C", dir, "package"]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(tgz)));
  writeFileSync(join(dir, "npm-cli.js"), `
    const fs = require("node:fs");
    if (process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || process.env.GITHUB_ENV ||
        process.env.npm_config_audit !== "false" || !process.argv.includes("--include=optional") ||
        !process.argv.includes("--ignore-scripts=false")) process.exit(1);
    fs.writeFileSync("bin", "native binary");
  `);
  const [first, second] = await Promise.all([installFromNpmTarball(pkg), installFromNpmTarball(pkg)]);
  expect(second).toBe(first);
  expect(readFileSync(first, "utf8")).toBe("native binary");
  expect(await installFromNpmTarball(pkg)).toBe(first);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("aborts stalled downloads, retries once, and removes the failed installation", async () => {
  vi.useFakeTimers();
  const retry = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    if (vi.mocked(fetch).mock.calls.length === 2) retry.resolve();
    signal.addEventListener("abort", () => reject(signal.reason));
  })));
  const rejected = expect(installFromNpmTarball(pkg)).rejects.toThrow(/did not install within/);
  await vi.advanceTimersByTimeAsync(180_000);
  await retry.promise;
  await vi.advanceTimersByTimeAsync(180_000);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(existsSync(join(dir, "agent-bin/npm--test-tool"))).toBe(false);
});
