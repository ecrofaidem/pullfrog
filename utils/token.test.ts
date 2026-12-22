import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acquireNewToken } from "./github.ts";
import { getGitHubInstallationToken, getMcpTokenRefresh, resolveTokens } from "./token.ts";

vi.mock("./github.ts", () => ({ acquireNewToken: vi.fn() }));
vi.mock("./secretCommands.ts", () => ({ maskSecret: vi.fn() }));

const oidc = { requestUrl: "https://example.test/oidc", requestToken: "fake" };
const params = { oidc, push: "enabled", authorPermission: undefined } as const;
const acquire = vi.mocked(acquireNewToken);
const revoked = new Set<string>();

beforeEach(() => {
  vi.stubEnv("GH_TOKEN", undefined);
  acquire.mockReset().mockResolvedValueOnce("git").mockResolvedValueOnce("mcp");
  revoked.clear();
  vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
    expect(init.method).toBe("DELETE");
    revoked.add(new Headers(init.headers).get("authorization")!.slice(7));
    return new Response(null, { status: 204 });
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("limits the review CLI to reads and does not expose a caller-supplied token as read-only", async () => {
  acquire.mockResolvedValueOnce("gh");
  const input = { ...params, authorPermission: "write", push: "disabled", readOnlyCli: true } as const;
  const tokens = await resolveTokens(input);
  expect(tokens.ghToken).toBe("gh");
  expect(acquire.mock.calls[0]![0]?.permissions).toEqual({ contents: "read" });
  expect(acquire.mock.calls[2]![0]?.permissions).toEqual({ contents: "read", checks: "read", actions: "read", issues: "read", pull_requests: "read" });
  await tokens[Symbol.asyncDispose]();
  vi.stubEnv("GH_TOKEN", "external");
  await using external = await resolveTokens(input);
  expect(external.ghToken).toBeUndefined();
});

it("omits workflow permission on an outsider's thread", async () => {
  await using tokens = await resolveTokens({ ...params, workflows: false });
  expect(tokens.gitToken).toBe("git");
  expect(acquire.mock.calls[0]![0]?.permissions).toEqual({ contents: "write" });
});

it("preserves scope across repeated read-token refreshes and stale requests", async () => {
  acquire.mockResolvedValueOnce("read1").mockResolvedValueOnce("read2").mockResolvedValueOnce("read3");
  const xrepo = { mode: "explicit" as const, read: ["app", "docs"], write: ["app"] };
  await using tokens = await resolveTokens({ ...params, xrepo, xrepoGrant: "grant" });
  expect(acquire.mock.calls[0]?.[0]).toMatchObject({ repos: ["app"], oidc: undefined });
  expect(await tokens.refreshGitToken!("read1")).toBe("read2");
  expect(await tokens.refreshGitToken!("read2")).toBe("read3");
  expect(await tokens.refreshGitToken!("read2")).toBe("read3");
  expect(acquire).toHaveBeenLastCalledWith({
    repos: ["app", "docs"], xrepoGrant: "grant", permissions: { contents: "read" }, oidc,
  });
  expect(tokens.readToken).toBe("read3");
  expect(tokens.gitToken).toBe("git");
  expect(() => tokens.refreshGitToken!("unknown")).toThrow("Unrecognized");
  expect(revoked).toEqual(new Set(["read1", "read2"]));
});

it("coalesces retries and revokes both superseded and final tokens", async () => {
  acquire.mockResolvedValueOnce("gh").mockResolvedValueOnce("mcp2");
  const tokens = await resolveTokens({ ...params, authorPermission: "write" });
  const refresh = getMcpTokenRefresh()!;
  expect(await Promise.all([refresh("mcp"), refresh("mcp")])).toEqual(["mcp2", "mcp2"]);
  expect(getGitHubInstallationToken()).toBe("mcp2");
  expect(acquire).toHaveBeenCalledTimes(4);
  await Promise.all([tokens[Symbol.asyncDispose](), tokens[Symbol.asyncDispose]()]);
  expect(revoked).toEqual(new Set(["git", "mcp", "mcp2", "gh"]));
});

it("revokes a late refresh without restoring disposed state", async () => {
  const tokens = await resolveTokens(params);
  const late = Promise.withResolvers<string>();
  acquire.mockReturnValueOnce(late.promise);
  const pending = getMcpTokenRefresh()!("mcp");
  await tokens[Symbol.asyncDispose]();
  late.resolve("late");
  await expect(pending).rejects.toThrow("disposed");
  expect(revoked).toEqual(new Set(["git", "mcp", "late"]));
  expect(getMcpTokenRefresh()).toBeUndefined();
  expect(() => getGitHubInstallationToken()).toThrow();
});

it("cleans up partially acquired credentials without touching user-supplied tokens", async () => {
  acquire.mockRejectedValueOnce(new Error("mint failed"));
  await expect(resolveTokens({ ...params, authorPermission: "write" })).rejects.toThrow("mint failed");
  vi.stubEnv("GH_TOKEN", "external");
  const tokens = await resolveTokens(params);
  await tokens[Symbol.asyncDispose]();
  expect(revoked).toEqual(new Set(["git", "mcp"]));
});
