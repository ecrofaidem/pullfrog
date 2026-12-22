import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decode } from "@toon-format/toon";
import { CreateCommentTool, EditCommentTool, ReportProgressTool } from "../mcp/comment.ts";
import { ReviewCheckpoint, ReviewCheckpointTool } from "../mcp/reviewCheckpoint.ts";
import { ReadFileTool } from "../mcp/readFile.ts";
import { CreatePullRequestReviewTool } from "../mcp/review.ts";
import { postReviewCleanup } from "./reviewCleanup.ts";
import type { ToolContext } from "../mcp/server.ts";
import { computeModes } from "../modes.ts";
import { initToolState, primaryRepoState } from "../toolState.ts";
import { createReviewCoverage, currentReviewCoverage, incompleteReviewIssue, loadReviewManifest, missingReviewPasses, planReview, recordReviewPasses, reviewCompletionBody, reviewPublicationBody, type LensDecision, type ReviewCoverage, type ReviewPass } from "./reviewCoverage.ts";
import { REVIEW_LENSES } from "./reviewLenses.ts";
import { appendReviewReceipt, attestReviewReceipt, createReviewReadState, createReviewReceipt, fetchReviewReceipt } from "./reviewResume.ts";

let root: string;
let coverage: ReviewCoverage;
const decisions = (): LensDecision[] => Object.keys(REVIEW_LENSES).map(id => ({ id: id as LensDecision["id"], status: id === "B" ? "selected" : "not_applicable", reason: id === "B" ? "Renamed interface affects consumers." : "The delta changes no behavior governed by this lens." }));
const evidence = [{ reference: "source.ts:2", trace: ["producer emits renamed field", "consumer reads renamed field"], outcome: "Both names agree; no stale consumer remains." }];
const pass = (id: string): ReviewPass => ({ id, status: "completed", evidence });

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function context(mode = "Review") {
  const toolState = initToolState({ owner: "test", name: "repo", dir: root, progressComment: undefined });
  const repo = primaryRepoState(toolState);
  repo.issueNumber = 1;
  repo.checkoutSha = coverage.scope.headSha;
  repo.reviewCoverage = coverage;
  toolState.selectedMode = mode;
  toolState.agent = "codex";
  return { agentId: "codex" as const, toolState };
}

function manifest(overrides: Record<string, unknown> = {}) {
  const data = {
    version: 2,
    changed_files: coverage.scope.changedFiles,
    instruction_files: [{ path: "AGENTS.md", sha256: createHash("sha256").update(readFileSync(join(root, "AGENTS.md"))).digest("hex") }],
    mechanical_checks: [
      { id: "rule:1", source: "AGENTS.md", class: "sweep", applies_to_diff: true },
      { id: "rule:2", source: "AGENTS.md", class: "sweep", applies_to_diff: false },
      { id: "rule:3", source: "AGENTS.md", class: "procedure", applies_to_diff: true },
      { id: "rule:4", source: "AGENTS.md", class: "invariant", applies_to_diff: true, enforced_by: "AGENTS.md" },
    ],
    ...overrides,
  };
  const path = join(root, "manifest.json");
  writeFileSync(path, JSON.stringify(data));
  return loadReviewManifest(path, root, root, coverage.scope);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pullfrog-review-coverage-"));
  git("init", "-q");
  git("config", "user.name", "Review test");
  git("config", "user.email", "review@example.invalid");
  writeFileSync(join(root, "AGENTS.md"), "Inspect every consumer of a renamed field.\n");
  git("add", "AGENTS.md");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const diffPath = join(root, "full.diff");
  writeFileSync(diffPath, "-oldName\n+newName\n");
  coverage = createReviewCoverage({ pullNumber: 1, headSha: git("rev-parse", "HEAD"), baseSha: "base", changedFiles: ["old/source.ts", "new/source.ts"], changedFilesPath: join(root, "files.txt"), diffPath });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("review manifest and scope", () => {
  it("accounts for excluded checks and runs only applicable sweeps", async () => {
    const imported = manifest();
    expect(imported.required).toEqual(["sweep:rule:1"]);
    expect(imported.excluded).toEqual([{ id: "rule:2", reason: "out_of_scope" }, { id: "rule:3", reason: "author_procedure" }, { id: "rule:4", reason: "ci_owned" }]);
    planReview(coverage, decisions(), imported);
    expect(missingReviewPasses(coverage)).toEqual(["correctness", "conventions", "documentation", "verification", "B", "sweep:rule:1"]);
  });
  it("rejects a partial file list, including a lost rename source", async () => {
    expect(() => manifest({ changed_files: ["new/source.ts"] })).toThrow("changed_files differ");
  });
  it("rejects duplicate and unclassified check IDs", async () => {
    const check = { id: "rule:1", source: "AGENTS.md", class: "sweep", applies_to_diff: true };
    expect(() => manifest({ mechanical_checks: [check, check] })).toThrow("duplicate");
    expect(() => manifest({ mechanical_checks: [{ ...check, class: "unclassified" }] })).toThrow("Unclassified");
  });
  it("rejects an absent provider explanation or a missing lens decision", async () => {
    expect(() => planReview(coverage, decisions(), undefined)).toThrow("Supply a manifest");
    expect(() => planReview(coverage, decisions().slice(1), manifest())).toThrow("every lens");
  });
  it("rejects source hashes from another revision", async () => {
    expect(() => manifest({ instruction_files: [{ path: "AGENTS.md", sha256: "stale" }] })).toThrow("Guidance changed");
  });
  it("preserves filenames with whitespace and control characters", async () => {
    const special = createReviewCoverage({ ...coverage.scope, changedFiles: ["old name.ts", "new\nname.ts", "a\\b.ts"] });
    expect(readFileSync(special.scope.changedFilesPath, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual(special.scope.changedFiles);
  });
  it("invalidates a changed checkout, wrong review ID, and modified diff artifact", async () => {
    const ctx = context();
    await expect(currentReviewCoverage(ctx, "other")).rejects.toThrow("stale");
    writeFileSync(coverage.scope.diffPath, "another diff");
    await expect(currentReviewCoverage(ctx)).rejects.toThrow("artifacts changed");
  });
  it("invalidates a changed unified diff even when the numbered display is unchanged", async () => {
    const unifiedDiffPath = join(root, "unified.diff");
    writeFileSync(unifiedDiffPath, "authoritative patch");
    const { id: _previousId, ...scope } = coverage.scope;
    coverage = createReviewCoverage({ ...scope, unifiedDiffPath });
    const ctx = context();
    await expect(currentReviewCoverage(ctx)).resolves.toBe(coverage);
    writeFileSync(unifiedDiffPath, "altered patch");
    await expect(currentReviewCoverage(ctx)).rejects.toThrow("artifacts changed");
  });
  it("detects rewritten submodules even when the PR sets ignore=all", async () => {
    git("init", "-q", "dependency-origin");
    git("-C", "dependency-origin", "config", "user.name", "Review test");
    git("-C", "dependency-origin", "config", "user.email", "review@example.invalid");
    writeFileSync(join(root, "dependency-origin", "source.ts"), "export const value = 1;\n");
    git("-C", "dependency-origin", "add", "source.ts");
    git("-C", "dependency-origin", "-c", "commit.gpgsign=false", "commit", "-qm", "dependency");
    git("-c", "protocol.file.allow=always", "submodule", "add", "./dependency-origin", "dependency");
    git("config", "-f", ".gitmodules", "submodule.dependency.ignore", "all");
    git("add", ".gitmodules", "dependency");
    git("-c", "commit.gpgsign=false", "commit", "-qm", "ignored dependency");
    const { id: _, ...scope } = coverage.scope;
    coverage = createReviewCoverage({ ...scope, headSha: git("rev-parse", "HEAD") });
    const ctx = context();
    writeFileSync(join(root, "dependency", "source.ts"), "export const value = 2;\n");
    expect(git("diff", "--quiet", "HEAD")).toBe("");
    await expect(currentReviewCoverage(ctx)).rejects.toThrow("Tracked checkout content changed");
    git("-C", "dependency", "add", "source.ts");
    git("-C", "dependency", "-c", "commit.gpgsign=false", "-c", "user.name=Review test", "-c", "user.email=review@example.invalid", "commit", "-qm", "rewritten dependency");
    expect(git("diff", "--quiet", "HEAD")).toBe("");
    await expect(currentReviewCoverage(ctx)).rejects.toThrow("Tracked checkout content changed");
  });
  it("does not execute a repository fsmonitor helper during coverage checks", async () => {
    const hook = join(root, "fsmonitor.sh");
    writeFileSync(hook, "#!/bin/sh\necho invoked > fsmonitor-invoked\n", { mode: 0o755 });
    git("config", "core.fsmonitor", hook);
    await currentReviewCoverage(context());
    expect(existsSync(join(root, "fsmonitor-invoked"))).toBe(false);
  });
  it("distinguishes two incremental baselines at the same head", async () => {
    const first = createReviewCoverage({ ...coverage.scope, beforeSha: "first" });
    const second = createReviewCoverage({ ...coverage.scope, beforeSha: "second" });
    expect(first.scope.id).not.toBe(second.scope.id);
  });
});

describe("Codex review completion", () => {
  it("can uncover an identity check outside the latest push without losing previous work", async () => {
    const ctx = context("IncrementalReview");
    const lenses = decisions();
    expect(ReviewCheckpoint.allows({ action: "plan", review_id: coverage.scope.id, lenses })).toBe(true);
    expect(() => planReview(coverage, lenses.filter(lens => lens.id !== "G"), manifest())).toThrow("every lens");
    planReview(coverage, lenses, manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    const identity = {
      id: "G", status: "completed" as const, evidence: [{
        reference: "access.ts:2",
        trace: ["An import can supply the account name and its owner.", "The grant compares the two caller-supplied values."],
        outcome: "The claimed owner has no independent confirmation.",
      }],
    };
    expect(() => recordReviewPasses(coverage, [identity, pass("unknown")])).toThrow("Unexpected");
    expect(() => recordReviewPasses(coverage, [identity, identity])).toThrow("duplicate");
    expect(coverage.plan!.required).not.toContain("G");
    expect(missingReviewPasses(coverage)).toEqual([]);
    recordReviewPasses(coverage, [{ ...identity, status: "incomplete" }]);
    expect(missingReviewPasses(coverage).sort()).toEqual(["G", "verification"]);
    expect(coverage.plan!.lenses.find(lens => lens.id === "G")?.status).toBe("selected");
    expect(lenses.find(lens => lens.id === "G")?.status).toBe("not_applicable");
    await expect(reviewCompletionBody(ctx, "Formatting only", true)).rejects.toThrow("coverage incomplete");
    recordReviewPasses(coverage, [identity]);
    expect(missingReviewPasses(coverage)).toEqual(["verification"]);
    recordReviewPasses(coverage, [pass("verification")]);
    expect(coverage.plan!.required.filter(id => id === "G")).toHaveLength(1);
    expect(missingReviewPasses(coverage)).toEqual([]);
  });

  it("rejects an evidence-free selected lens and premature verification", async () => {
    planReview(coverage, decisions(), manifest());
    expect(() => recordReviewPasses(coverage, [{ ...pass("B"), evidence: [] }])).toThrow("needs concrete");
    expect(() => recordReviewPasses(coverage, [{ ...pass("B"), evidence: [{ ...evidence[0]!, trace: ["checked"] }] }])).toThrow("at least two");
    expect(() => recordReviewPasses(coverage, [pass("verification")])).toThrow("other required");
    expect(coverage.passes).toEqual({});
  });
  it.each(["Review", "IncrementalReview"])("blocks every clean %s exit until required passes finish", async mode => {
    const ctx = context(mode);
    await expect(reviewCompletionBody(ctx, "No new issues", true)).rejects.toThrow("coverage incomplete");
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.filter(id => id !== "verification").map(pass));
    await expect(reviewCompletionBody(ctx, "No new issues", true)).rejects.toThrow("verification");
    recordReviewPasses(coverage, [pass("verification")]);
    expect(await reviewCompletionBody(ctx, "No new issues", true)).toBe("No new issues");
    expect(await incompleteReviewIssue(ctx.toolState)).toBeUndefined();
  });
  it("failed sweeps stay incomplete and cannot be verified", async () => {
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, [{ id: "sweep:rule:1", status: "incomplete", evidence: [{ reference: "shell call 12", trace: ["grep tried source.ts"], outcome: "command failed with exit 2; no scan result" }] }]);
    expect(missingReviewPasses(coverage)).toContain("sweep:rule:1");
    expect(() => recordReviewPasses(coverage, [pass("verification")])).toThrow();
  });
  it("preserves useful partial findings without publishing the internal checkpoint explanation", async () => {
    const ctx = context();
    coverage.limitation = "sweep:rule:1 failed after bounded retries of authoritative reads";
    coverage.publicSummary = "The database check could not run because its required tool is missing.";
    const summary = "Found one stale consumer.\n\nChanged the account identifier and its callers.";
    const body = await reviewCompletionBody(ctx, summary);
    expect(body).toContain("Review incomplete");
    expect(body).toContain(coverage.publicSummary);
    expect(body).toContain(summary);
    expect(body).not.toContain("sweep:rule:1");
    expect(body).not.toContain("bounded retries");
    await expect(reviewCompletionBody(ctx, "LGTM; ready to merge. No new issues.")).rejects.toThrow("clean verdict");
    await expect(reviewCompletionBody(ctx, "All changes are correct.")).rejects.toThrow("clean verdict");
    await expect(reviewCompletionBody(ctx, "Some findings", true)).rejects.toThrow("cannot approve");
  });
  it("keeps an explicit limitation authoritative after passes were recorded", async () => {
    const ctx = context();
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    coverage.limitation = "The final reproduction could not be completed.";
    await expect(reviewCompletionBody(ctx, "LGTM", true)).rejects.toThrow("cannot approve");
    await expect(reviewCompletionBody(ctx, "LGTM")).rejects.toThrow("clean verdict");
  });
  it("keeps manifest IDs out of the public incomplete summary", async () => {
    const ctx = context();
    planReview(coverage, decisions(), manifest({ mechanical_checks: [{ id: "unsafe\n@someone `markdown`", source: "AGENTS.md", class: "sweep", applies_to_diff: true }] }));
    coverage.limitation = "Required scan is unavailable.";
    expect(await reviewCompletionBody(ctx, "Incomplete review")).not.toContain("@someone");
    expect(await reviewCompletionBody(ctx, "Incomplete review")).not.toContain("markdown");
  });
  it("rechecking an earlier pass invalidates final verification", async () => {
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    recordReviewPasses(coverage, [pass("B")]);
    expect(missingReviewPasses(coverage)).toEqual(["verification"]);
  });
  it("rewritten guidance cannot certify itself with a fresh manifest", async () => {
    const ctx = context();
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    writeFileSync(join(root, "AGENTS.md"), "Changed guidance\n");
    await expect(reviewCompletionBody(ctx, "No new issues", true)).rejects.toThrow("Tracked checkout content changed");
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    await expect(reviewCompletionBody(ctx, "No new issues", true)).rejects.toThrow("Tracked checkout content changed");
  });
  it("keeps other harnesses and non-review modes unaffected", async () => {
    expect(await reviewCompletionBody({ ...context(), agentId: "opencode" }, "No new issues", true)).toBe("No new issues");
    expect(await reviewCompletionBody(context("Build"), "Built feature")).toBe("Built feature");
  });
  it("Codex full/incremental prompts use passes while other harnesses retain specialists", async () => {
    for (const name of ["Review", "IncrementalReview"]) {
      const codex = computeModes("codex").find(mode => mode.name === name)!.prompt!;
      expect(codex).toContain("Review coverage");
      expect(codex).toContain("explicitly authorized to delegate");
      expect(codex).toContain('fork_turns="none"');
      expect(codex).toContain("wait_agent until list_agents shows no running subagent");
      expect(codex).not.toContain("**specialist decision**");
      expect(codex).toContain("review_checkpoint");
      expect(codex).toContain("Identity and authority");
      expect(codex).toContain("one caller can control both");
      expect(codex).toContain("even on a comment-only follow-up");
      expect(computeModes("opencode").find(mode => mode.name === name)!.prompt).toContain("**specialist decision**");
    }
  });
});


describe("review_checkpoint tool", () => {
  it.each(["Review", "IncrementalReview"])("plans and records %s coverage through the MCP boundary", async mode => {
    const ctx = { ...context(mode), tmpdir: root } as ToolContext;
    const checkpoint = ReviewCheckpointTool(ctx);
    const call = (params: Parameters<typeof checkpoint.execute>[0]) => checkpoint.execute(params, {} as never);
    const review_id = coverage.scope.id;
    const planned = await call({ action: "plan", review_id, lenses: decisions(), no_manifest_reason: "Checked root instructions and scripts; this fixture has no governance provider." });
    expect(planned).not.toHaveProperty("isError", true);
    expect(coverage.plan!.required).toContain("B");
    const premature = await call({ action: "record", review_id, passes: [pass("verification")] });
    expect(premature).toHaveProperty("isError", true);
    const recorded = await call({ action: "record", review_id, passes: coverage.plan!.required.map(pass) });
    expect(recorded).not.toHaveProperty("isError", true);
    expect(await reviewCompletionBody(ctx, "No new issues.", true)).toBe("No new issues.");
    const stale = await call({ action: "record", review_id: "previous-head", passes: [pass("B")] });
    expect(stale).toHaveProperty("isError", true);
  });

  it("declares a visible limitation and rejects non-Codex sessions", async () => {
    const ctx = { ...context(), tmpdir: root } as ToolContext;
    const params = { action: "incomplete" as const, review_id: coverage.scope.id, reason: "Manifest provider failed after retry.", public_summary: "The repository's review-check configuration could not be loaded." };
    const result = await ReviewCheckpointTool(ctx).execute(params, {} as never);
    expect(result).not.toHaveProperty("isError", true);
    expect(await reviewCompletionBody(ctx, "Verified finding.")).toContain(params.public_summary);
    expect(await reviewCompletionBody(ctx, "Verified finding.")).not.toContain(params.reason);
    await expect(reviewCompletionBody(ctx, "No new issues.", true)).rejects.toThrow();
    const unsupported = await ReviewCheckpointTool({ ...ctx, agentId: "opencode" }).execute(params, {} as never);
    expect(unsupported).toHaveProperty("isError", true);
  });
});


describe("review publication freshness", () => {
  it("only carries a prior verdict through a verified non-substantive change, including silent dispatches", async () => {
    const ctx = context("IncrementalReview");
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    coverage.limitation = "A blocking check did not run";
    const publication = {
      ...ctx,
      repo: { owner: "test", name: "repo" },
      payload: { event: { issue_number: 1, silent: true } },
      octokit: { rest: { pulls: { get: vi.fn().mockResolvedValue({ data: { head: { sha: coverage.scope.headSha } } }) } } },
    } as unknown as ToolContext;
    const post = () => ReportProgressTool(publication).execute({ body: "Formatting changes.", no_review_needed: true }, {} as never);
    expect(JSON.stringify(await post())).toContain("cannot approve");
    expect(ctx.toolState.noReviewNeededSha).toBeUndefined();
    delete coverage.limitation;
    expect(await post()).not.toHaveProperty("isError", true);
    expect(ctx.toolState.noReviewNeededSha).toBe(coverage.scope.headSha);
  });
  it.each(["Review", "IncrementalReview"])("binds every comment completion path to its actual target in %s", async mode => {
    const ctx = context(mode);
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    const createComment = vi.fn();
    const updateComment = vi.fn();
    const publication = {
      ...ctx,
      repo: { owner: "test", name: "repo" },
      payload: { event: { issue_number: 2 } },
      octokit: { rest: {
        pulls: { get: vi.fn().mockResolvedValue({ data: { head: { sha: coverage.scope.headSha }, base: { sha: coverage.scope.baseSha } } }) },
        issues: { createComment, updateComment, getComment: vi.fn().mockResolvedValue({ data: { issue_url: "https://api.github.com/repos/test/repo/issues/2" } }) },
      } },
    } as unknown as ToolContext;
    for (const result of [
      await CreateCommentTool(publication).execute({ issueNumber: 2, body: "No new issues" }, {} as never),
      await ReportProgressTool(publication).execute({ body: "No new issues" }, {} as never),
      await EditCommentTool(publication).execute({ commentId: 5, body: "No new issues" }, {} as never),
    ]) {
      expect(result).toHaveProperty("isError", true);
      expect(JSON.stringify(result)).toContain("Publication target differs");
    }
    // Publishing to the checked-out PR must still enforce coverage when the event targets another PR.
    coverage.passes = {};
    const missing = await CreateCommentTool(publication).execute({ issueNumber: 1, body: "No new issues" }, {} as never);
    expect(missing).toHaveProperty("isError", true);
    expect(JSON.stringify(missing)).toContain("Review coverage incomplete");
    expect(createComment).not.toHaveBeenCalled();
    expect(updateComment).not.toHaveBeenCalled();
  });

  it.each(["Review", "IncrementalReview"])("reports missing checkout coverage in %s", async mode => {
    const ctx = context(mode);
    primaryRepoState(ctx.toolState).reviewCoverage = undefined;
    expect(await incompleteReviewIssue(ctx.toolState)).toContain("checkout_pr");
    ctx.toolState.agent = "opencode";
    expect(await incompleteReviewIssue(ctx.toolState)).toBeUndefined();
  });

  it.each(["head", "base"])("publishes the pinned revision after the remote %s advances", async changed => {
    const ctx = context();
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    const get = vi.fn().mockResolvedValue({ data: { head: { sha: coverage.scope.headSha }, base: { sha: coverage.scope.baseSha } } });
    const publication = { ...ctx, repo: { owner: "test", name: "repo" }, octokit: { rest: { pulls: { get } } } } as unknown as ToolContext;
    await expect(reviewPublicationBody(publication, "No new issues", 1, true)).resolves.toBe("No new issues");
    await expect(reviewPublicationBody(publication, "No new issues", 2)).rejects.toThrow("Publication target differs");
    await expect(reviewPublicationBody({ ...publication, repo: { ...publication.repo, name: "other" } }, "No new issues", 1)).rejects.toThrow("Publication target differs");
    get.mockResolvedValue({ data: { head: { sha: changed === "head" ? "new-head" : coverage.scope.headSha }, base: { sha: changed === "base" ? "new-base" : coverage.scope.baseSha } } });
    const body = await reviewPublicationBody(publication, "No new issues", 1, true);
    if (changed === "head") {
      expect(body).toContain(coverage.scope.headSha.slice(0, 7));
      expect(body).toContain("new-hea");
    } else {
      expect(body).toBe("No new issues");
    }
    coverage.limitation = "Verification unavailable";
    await expect(reviewPublicationBody(publication, "No new issues", 1, true)).rejects.toThrow("Incomplete coverage");
  });

  it.each([
    [undefined, true, true, false, "COMMENT"],
    ["reviewed", true, true, false, "COMMENT"],
    [undefined, false, true, false, "APPROVE"],
    [undefined, true, false, true, "REQUEST_CHANGES"],
  ] as const)("finishes pinned review (anchor %s, moved %s, approve %s, block %s)", async (anchor, moved, approved, request_changes, event) => {
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    const reviewed = coverage.scope.headSha;
    const createReview = vi.fn().mockResolvedValue({ data: { id: 8 } });
    const submitReview = vi.fn().mockResolvedValue({ data: { id: 8, node_id: "review-node", html_url: "https://github.com/test/repo/pull/1#review-8" } });
    const createWorkflowDispatch = vi.fn().mockResolvedValue({});
    const ctx = {
      ...context(), repo: { owner: "test", name: "repo" }, prApproveEnabled: true,
      payload: { version: "0.1.98", event: { issue_number: 1 } },
      octokit: {
        graphql: vi.fn().mockResolvedValue({ repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } }),
        rest: { pulls: {
          get: vi.fn().mockResolvedValue({ data: { head: { sha: moved ? "new-head" : reviewed, ref: "feature" }, base: { sha: "base", repo: { default_branch: "main" } }, state: "open", user: { login: "author" } } }),
          createReview, submitReview,
        }, actions: { createWorkflowDispatch } },
      },
    } as unknown as ToolContext;
    const result = await CreatePullRequestReviewTool(ctx).execute({ pull_number: 1, body: approved ? "> ✅ No new issues found." : "> ⚠️ A verified issue requires changes.", approved, request_changes, ...(anchor ? { commit_id: reviewed } : {}) }, {} as never);
    expect(result).not.toHaveProperty("isError", true);
    expect(createReview).toHaveBeenCalledWith(expect.objectContaining({ commit_id: reviewed }));
    expect(submitReview).toHaveBeenCalledWith(expect.objectContaining({ event }));
    expect(primaryRepoState(ctx.toolState).checkoutSha).toBe(reviewed);
    expect(ctx.toolState.approval).toMatchObject({ wouldApprove: approved, sha: reviewed });
    expect(ctx.toolState.review?.reviewedSha).toBe(reviewed);
    expect(JSON.stringify(result)).not.toContain("checkout_pr");
    const progress = await ReportProgressTool(ctx).execute({ body: "Published the reviewed revision." }, {} as never);
    expect(progress).not.toHaveProperty("isError", true);
    expect(await incompleteReviewIssue(ctx.toolState)).toBeUndefined();
    await postReviewCleanup(ctx);
    expect(createWorkflowDispatch).toHaveBeenCalledTimes(moved ? 1 : 0);
    if (moved) {
      const payload = JSON.parse(createWorkflowDispatch.mock.calls[0]![0].inputs.prompt);
      expect(payload.event).toMatchObject({ trigger: "pull_request_synchronize", before_sha: reviewed });
    }
  });

  it("refuses an explicit review anchor outside the verified checkout", async () => {
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    const createReview = vi.fn();
    const ctx = { ...context(), repo: { owner: "test", name: "repo" }, payload: { event: {} }, octokit: { rest: { pulls: {
      get: vi.fn().mockResolvedValue({ data: { head: { sha: coverage.scope.headSha }, base: { sha: "base" }, user: { login: "author" } } }), createReview,
    } } } } as unknown as ToolContext;
    const result = await CreatePullRequestReviewTool(ctx).execute({ pull_number: 1, body: "> ✅ No new issues found.", commit_id: "unreviewed" }, {} as never);
    expect(result).toHaveProperty("isError", true);
    expect(JSON.stringify(result)).toContain("commit_id must match");
    expect(createReview).not.toHaveBeenCalled();
  });

  it.each(["codex", "opencode"] as const)("preserves a bare stale approval and its follow-up for %s", async agentId => {
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    const reviewed = coverage.scope.headSha;
    const get = vi.fn().mockResolvedValue({ data: { head: { sha: "new-head", ref: "feature" }, base: { sha: "base", repo: { default_branch: "main" } }, state: "open", user: { login: "author" } } });
    const submitReview = vi.fn().mockResolvedValue({ data: { id: 9, node_id: "review-node" } });
    const createWorkflowDispatch = vi.fn().mockResolvedValue({});
    const ctx = { ...context(), agentId, repo: { owner: "test", name: "repo" }, prApproveEnabled: true,
      payload: { version: "0.1.98", event: { issue_number: 1 } },
      octokit: { graphql: vi.fn().mockResolvedValue({ repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } }), rest: {
        pulls: { get, createReview: vi.fn().mockResolvedValue({ data: { id: 9 } }), submitReview },
        actions: { createWorkflowDispatch },
      } },
    } as unknown as ToolContext;
    ctx.toolState.agent = agentId;
    const result = await CreatePullRequestReviewTool(ctx).execute({ pull_number: 1, body: "", approved: true }, {} as never);
    expect(result).not.toHaveProperty("isError", true);
    expect(get).toHaveBeenCalledOnce();
    expect(submitReview).toHaveBeenCalledWith(expect.objectContaining({ event: "COMMENT", body: expect.stringContaining(reviewed.slice(0, 7)) }));
    expect(submitReview.mock.calls[0]![0].body).toContain("new-hea");
    expect(ctx.toolState.review?.reviewedSha).toBe(reviewed);
    await postReviewCleanup(ctx);
    expect(createWorkflowDispatch).toHaveBeenCalledOnce();
  });

  it("still rejects placeholder bodies when the head moved", async () => {
    planReview(coverage, decisions(), manifest());
    recordReviewPasses(coverage, coverage.plan!.required.map(pass));
    const createReview = vi.fn();
    const ctx = { ...context(), repo: { owner: "test", name: "repo" }, payload: { event: {} }, octokit: { rest: { pulls: {
      get: vi.fn().mockResolvedValue({ data: { head: { sha: "new-head" }, base: { sha: "base" }, user: { login: "author" } } }), createReview,
    } } } } as unknown as ToolContext;
    const result = await CreatePullRequestReviewTool(ctx).execute({ pull_number: 1, body: "test" }, {} as never);
    expect(result).toHaveProperty("isError", true);
    expect(JSON.stringify(result)).toContain("placeholder");
    expect(createReview).not.toHaveBeenCalled();
  });
});

describe("large review continuation through the tools", () => {
  it("reads a 77-file patch, publishes coverage, then requires the whole patch again on the next push", async () => {
    const rawPath = join(root, "review.raw.diff");
    const raw = Array.from({ length: 77 }, (_, index) => `diff --git a/file${index}.ts b/file${index}.ts\n--- a/file${index}.ts\n+++ b/file${index}.ts\n@@ -1 +1 @@\n-old\n+${"content".repeat(30)}${index}\n`).join("");
    writeFileSync(rawPath, raw);
    const { id: initialId, ...initialScope } = coverage.scope;
    coverage = createReviewCoverage({ ...initialScope, baseSha: coverage.scope.headSha, unifiedDiffPath: rawPath });
    coverage.readCoverage = [createReviewReadState(rawPath)];
    let ctx = { ...context(), tmpdir: root, repo: { owner: "test", name: "repo" } } as ToolContext;
    const imported = manifest();
    const execute = async (tool: ReturnType<typeof ReadFileTool>, params: Parameters<typeof tool.execute>[0]) => {
      const result = await tool.execute(params, {} as never);
      expect(result).not.toHaveProperty("isError", true);
      if (!result || typeof result !== "object" || !("content" in result)) throw new Error("Expected tool content");
      const first = result.content[0];
      if (!first || first.type !== "text") throw new Error("Expected text content");
      return decode(first.text) as { next_cursor: string | null };
    };
    let checkpoint = ReviewCheckpointTool(ctx);
    await checkpoint.execute({ action: "plan", review_id: coverage.scope.id, lenses: decisions(), manifest_path: join(root, "manifest.json") }, {} as never);
    const premature = await checkpoint.execute({ action: "record", review_id: coverage.scope.id, passes: coverage.plan!.required.map(pass) }, {} as never);
    expect(premature).toHaveProperty("isError", true);
    const reader = ReadFileTool(ctx);
    let page = await execute(reader, { path: rawPath, max_chars: 12000 });
    expect(page.next_cursor).toBeTypeOf("string");
    while (page.next_cursor) page = await execute(reader, { path: rawPath, cursor: page.next_cursor, max_chars: 12000 });
    const recorded = await checkpoint.execute({ action: "record", review_id: coverage.scope.id, passes: coverage.plan!.required.map(pass) }, {} as never);
    expect(recorded).not.toHaveProperty("isError", true);
    expect(await reviewCompletionBody(ctx, "No new issues found.", true)).toBe("No new issues found.");
    const receipt = createReviewReceipt("test/repo", coverage)!;
    expect(receipt.complete).toBe(true);
    const check = { name: "pullfrog", head_sha: coverage.scope.headSha, app: { slug: "prfrog" }, external_id: "" };
    const checks = {
      get: vi.fn().mockImplementation(async () => ({ data: check })),
      update: vi.fn().mockImplementation(async (params: { external_id: string }) => { check.external_id = params.external_id; }),
    };
    const attested = await attestReviewReceipt({ ...ctx, payload: { ...ctx.payload, checkRun: { id: "123" } }, octokit: { rest: { checks } } } as unknown as ToolContext, receipt);
    expect(attested).toBeDefined();
    const published = appendReviewReceipt("No new issues found.", attested);
    const beforeSha = coverage.scope.headSha;
    const { id: savedId, ...savedScope } = coverage.scope;
    writeFileSync(join(root, "source.ts"), "export const changed = true;\n");
    git("add", "source.ts"); git("-c", "commit.gpgsign=false", "commit", "-qm", "follow-up");
    writeFileSync(rawPath, raw.replace("content76\n", "changed76\n"));
    const deltaPath = join(root, "delta.diff"); writeFileSync(deltaPath, "-old\n+changed\n");
    coverage = createReviewCoverage({ ...savedScope, headSha: git("rev-parse", "HEAD"), beforeSha, incrementalDiffPath: deltaPath });
    coverage.readCoverage = [createReviewReadState(rawPath), createReviewReadState(deltaPath)];
    ctx = { ...context("IncrementalReview"), tmpdir: root, repo: { owner: "test", name: "repo" }, octokit: { paginate: vi.fn().mockResolvedValue([{ id: 10, user: { login: "prfrog[bot]", type: "Bot" }, state: "COMMENTED", submitted_at: new Date().toISOString(), commit_id: beforeSha, body: published }]), rest: { checks, pulls: { listReviews: vi.fn() } } } } as unknown as ToolContext;
    coverage.previousReceipt = await fetchReviewReceipt(ctx, 1, beforeSha);
    checkpoint = ReviewCheckpointTool(ctx);
    planReview(coverage, decisions(), imported);
    const status = await checkpoint.execute({ action: "status", review_id: coverage.scope.id }, {} as never);
    expect(JSON.stringify(status)).toContain("\\npriorReviewComplete: true\\n");
    expect(coverage.passes).toEqual({});
    expect(coverage.readCoverage[0]!.coveredRanges).toEqual([]);
    await expect(reviewCompletionBody(ctx, "No new issues.", true)).rejects.toThrow("coverage incomplete");
    const nextReader = ReadFileTool(ctx);
    await execute(nextReader, { path: rawPath, start_line: 457, max_chars: 12000 });
    await execute(nextReader, { path: deltaPath });
    const changedOnly = await checkpoint.execute({ action: "record", review_id: coverage.scope.id, passes: coverage.plan!.required.map(pass) }, {} as never);
    expect(changedOnly).toHaveProperty("isError", true);
    let again = await execute(nextReader, { path: rawPath, max_chars: 12000 });
    while (again.next_cursor) again = await execute(nextReader, { path: rawPath, cursor: again.next_cursor, max_chars: 12000 });
    const finished = await checkpoint.execute({ action: "record", review_id: coverage.scope.id, passes: coverage.plan!.required.map(pass) }, {} as never);
    expect(finished).not.toHaveProperty("isError", true);
    expect(await reviewCompletionBody(ctx, "No new issues.", true)).toBe("No new issues.");
  }, 15000);
});
