import { afterEach, expect, it, vi } from "vitest";
import { staleInstallNote } from "./dependencies.ts";
import type { ToolContext } from "./server.ts";

const git = vi.hoisted(() => vi.fn());
vi.mock("../utils/shell.ts", () => ({ $: git }));

const ctx = {
  toolState: { dependencyInstallation: { head: "before" } },
  payload: { shell: "restricted" },
} as ToolContext;

afterEach(() => git.mockReset());

it("warns about new lockfiles and nested manifests without rerunning prep", () => {
  git.mockReturnValueOnce("after").mockReturnValueOnce("src/a.ts\nweb/package.json\npnpm-lock.yaml\n");
  const note = staleInstallNote(ctx);
  expect(note).toContain("web/package.json, pnpm-lock.yaml");
  expect(note).not.toContain("a.ts");
  expect(git).toHaveBeenLastCalledWith("git", ["diff", "--no-renames", "--name-only", "before", "after"], { log: false });
});

it("stays quiet on unchanged inputs and read-only runs", () => {
  git.mockReturnValueOnce("before").mockReturnValueOnce("after").mockReturnValueOnce("web/src/a.ts");
  expect(staleInstallNote(ctx)).toBe("");
  expect(staleInstallNote(ctx)).toBe("");
  expect(staleInstallNote({ ...ctx, payload: { ...ctx.payload, shell: "disabled" } })).toBe("");
  expect(git).toHaveBeenCalledTimes(3);
});

it("can still return the checkout if the old tree is unavailable", () => {
  git.mockReturnValueOnce("after").mockImplementationOnce(() => { throw new Error("unavailable"); });
  expect(staleInstallNote(ctx)).toContain("Check for changes");
});
