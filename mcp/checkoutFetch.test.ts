import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initToolState, primaryRepoState } from "../toolState.ts";
import { $gitFetchWithDeepen } from "../utils/gitAuth.ts";
import { CheckoutPrTool } from "./checkout.ts";
import type { ToolContext } from "./server.ts";

vi.mock("../utils/gitAuth.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../utils/gitAuth.ts")>(),
  $gitFetchWithDeepen: vi.fn(),
}));

const original = process.cwd();
let dir: string;
let work: string;
let source: string;
let base: string;
let forkPoint: string;
let before: string;
let head: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function identity(cwd: string) {
  git(cwd, "config", "user.name", "Reviewer");
  git(cwd, "config", "user.email", "test@example.invalid");
  git(cwd, "config", "commit.gpgSign", "false");
}

function commit(path: string, text: string) {
  writeFileSync(join(source, path), text + "\n");
  git(source, "add", path);
  git(source, "commit", "-qm", text);
  return git(source, "rev-parse", "HEAD");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prfrog-fetch-"));
  vi.stubEnv("PULLFROG_TEMP_DIR", dir);
  vi.stubEnv("PULLFROG_DISABLE_CHANGE_IMPACT", "1");
  work = join(dir, "work");
  source = join(dir, "upstream");
  git(dir, "init", "-qb", "main", source);
  identity(source);
  git(source, "config", "uploadpack.allowAnySHA1InWant", "true");
  forkPoint = commit("review.ts", "original");
  git(source, "checkout", "-qb", "previous");
  before = commit("review.ts", "previous version");
  git(source, "checkout", "-q", "main");
  base = commit("elsewhere.ts", "base-only");
  git(source, "checkout", "-qb", "feature");
  head = commit("review.ts", "new version");
  git(source, "checkout", "-q", "main");
  git(source, "update-ref", "refs/pull/7/head", before);
  git(dir, "clone", "-q", "--depth=1", "--single-branch", "file://" + source, work);
  identity(work);
  process.chdir(work);
  vi.mocked($gitFetchWithDeepen).mockReset().mockImplementation(async args => {
    git(work, "fetch", ...args);
    return {} as never;
  });
});

afterEach(() => {
  process.chdir(original);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const toolState = initToolState({ owner: "o", name: "r", dir: work, progressComment: undefined });
  toolState.selectedMode = "Review";
  toolState.agent = "codex";
  const primary = primaryRepoState(toolState);
  primary.beforeSha = before;
  const pr = { data: {
    number: 7, state: "open", additions: 1, deletions: 1, head: { sha: head, ref: "feature", repo: { full_name: "o/r" } },
    base: { sha: base, ref: "main", repo: { full_name: "o/r" } }, maintainer_can_modify: true,
  } };
  const pulls = { get: vi.fn().mockResolvedValue(pr), listFiles: vi.fn(), listReviews: vi.fn() };
  const compareCommits = vi.fn(async ({ head: sha }) => ({
    data: { ahead_by: 1, behind_by: 0, merge_base_commit: { sha: sha === before ? forkPoint : base } },
  }));
  const ctx = {
    agentId: "codex", toolState, gitToken: "", repo: { owner: "o", name: "r" }, payload: { shell: "disabled" },
    octokit: {
      rest: { pulls, repos: { compareCommits } },
      paginate: vi.fn(async fn => fn === pulls.listFiles ? [{ filename: "review.ts", patch: "@@ -1 +1 @@\n-original\n+new version" }] : []),
      graphql: vi.fn().mockResolvedValue({ repository: { pullRequest: { timelineItems: { nodes: [] } } } }),
    },
  } as unknown as ToolContext;
  return { primary, pulls, toolState, compareCommits, checkout: async () => CheckoutPrTool(ctx).execute({ pull_number: 7 }, {} as never) };
}

it("checks out the API head despite a stale pull ref, and narrows shallow fetches to the PR", async () => {
  const { primary, checkout } = fixture();
  const result = await checkout();
  expect(result, JSON.stringify(result)).not.toHaveProperty("isError", true);
  expect(primary.checkoutSha).toBe(head);
  expect(primary.checkoutSize).toEqual({ sha: head, lines: 2 });
  expect(git(work, "rev-parse", "HEAD")).toBe(head);
  expect(git(work, "branch", "--show-current")).toBe("pr-7");
  expect(git(work, "merge-base", "origin/main", "HEAD")).toBe(base);
  const scope = primary.reviewCoverage!.scope;
  expect(readFileSync(scope.unifiedDiffPath!, "utf8")).toContain("+new version");
  expect(scope.changedFiles).toEqual(["review.ts"]);
  const delta = readFileSync(scope.incrementalDiffPath!, "utf8");
  expect(delta).toContain("previous version");
  expect(delta).toContain("new version");
  expect(delta).not.toContain("base-only");
  expect(delta.endsWith("\n")).toBe(true);
  const fetches = vi.mocked($gitFetchWithDeepen).mock.calls.map(([args]) => args);
  expect(fetches[0]).toContain("--depth=1");
  expect(fetches.find(args => args[0]?.startsWith("--deepen="))?.slice(-3)).toEqual(["origin", base, head]);
  expect(fetches.some(args => args.at(-1) === "origin")).toBe(false);
  expect(git(source, "for-each-ref", "refs/heads/pullfrog")).toBe("");
});

it("never marks the workflow's starting head as reviewed on a fetch failure", async () => {
  const { primary, checkout } = fixture();
  vi.mocked($gitFetchWithDeepen).mockRejectedValueOnce(new Error("network down"));
  expect(await checkout()).toHaveProperty("isError", true);
  expect(primary.checkoutSha).toBeUndefined();
  expect(primary.reviewCoverage).toBeUndefined();
});

it("uses the full patch if the previous revision is unreachable", async () => {
  const { primary, checkout } = fixture();
  primary.beforeSha = "f".repeat(40);
  expect(await checkout()).not.toHaveProperty("isError", true);
  const scope = primary.reviewCoverage!.scope;
  expect(scope.incrementalDiffPath).toBeUndefined();
  expect(readFileSync(scope.unifiedDiffPath!, "utf8")).toContain("+new version");
});

it("waits for a background install to restore tracked files and coalesces concurrent checkouts", async () => {
  const { primary, checkout, toolState, pulls } = fixture();
  writeFileSync(join(work, "review.ts"), "installing");
  const promise = Promise.resolve().then(() => {
    git(work, "restore", "review.ts");
    toolState.dependencyInstallation!.status = "completed";
    return [];
  });
  toolState.dependencyInstallation = { status: "in_progress", promise, head: base, results: undefined };
  const [first, second] = await Promise.all([checkout(), checkout()]);
  expect(first).not.toHaveProperty("isError", true);
  expect(first).toEqual(second);
  expect(pulls.get).toHaveBeenCalledTimes(2);
  expect(primary.checkoutSha).toBe(head);
  expect(primary.checkoutSize).toEqual({ sha: head, lines: 2 });
});
