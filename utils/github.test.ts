import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acquireNewToken } from "./github.ts";

const request = vi.fn();
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
beforeEach(() => {
  vi.stubEnv("GITHUB_REPOSITORY", "user/app");
  vi.stubEnv("GITHUB_ACTIONS", undefined);
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", undefined);
  vi.stubEnv("GITHUB_APP_ID", "1234");
  vi.stubEnv("GITHUB_PRIVATE_KEY", privateKey.export({ format: "pem", type: "pkcs8" }).toString());
  vi.stubGlobal("fetch", request.mockReset());
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("asks about only this repository and retries a transient lookup failure", async () => {
  vi.useFakeTimers();
  request.mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
    .mockResolvedValueOnce(Response.json({ id: 33 })).mockResolvedValueOnce(Response.json({ token: "scoped" }));
  const issued = acquireNewToken({ permissions: { contents: "read" } });
  await vi.runAllTimersAsync();
  expect(await issued).toBe("scoped");
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "https://api.github.com/repos/user/app/installation",
    "https://api.github.com/repos/user/app/installation",
    "https://api.github.com/app/installations/33/access_tokens",
  ]);
  expect(JSON.parse(request.mock.calls[2]![1].body)).toEqual({ permissions: { contents: "read" } });
});

it.each([[403, "403"], [404, "No installation found"]] as const)("preserves terminal %i responses", async (status, message) => {
  request.mockResolvedValueOnce(new Response("denied", { status }));
  await expect(acquireNewToken()).rejects.toThrow(message);
  expect(request).toHaveBeenCalledTimes(1);
});
