import { afterEach, expect, it, vi } from "vitest";
import { filterEnv, filterEnvForUntrustedCode, resolveEnv } from "./secrets.ts";

afterEach(() => vi.unstubAllEnvs());

it("keeps runner metadata but drops custom runner variables and command files for installers", () => {
  vi.stubEnv("RUNNER_OS", "Linux");
  vi.stubEnv("RUNNER_PRIVATE", "secret");
  vi.stubEnv("GITHUB_PAT", "secret");
  vi.stubEnv("GITHUB_ENV", "command-file");
  vi.stubEnv("GITHUB_REPOSITORY", "org/name");
  const env = filterEnv();
  expect(env).toMatchObject({ RUNNER_OS: "Linux", GITHUB_REPOSITORY: "org/name", GITHUB_ENV: "command-file" });
  expect(env).not.toHaveProperty("RUNNER_PRIVATE");
  expect(env).not.toHaveProperty("GITHUB_PAT");
  expect(filterEnvForUntrustedCode()).not.toHaveProperty("GITHUB_ENV");
});

it("changing the shell PATH leaves the parent PATH alone", () => {
  const before = process.env.PATH;
  resolveEnv("inherit").PATH = "/tmp";
  expect(process.env.PATH).toBe(before);
});
