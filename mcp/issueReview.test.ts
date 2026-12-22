import { expect, it, vi } from "vitest";
import { buildPostRunPrompt, collectPostRunIssues } from "../agents/postRun.ts";
import type { AgentRunContext } from "../agents/shared.ts";
import { computeModes } from "../modes.ts";
import { initToolState, primaryRepoState } from "../toolState.ts";
import { postReviewCleanup } from "../utils/reviewCleanup.ts";
import { ReportProgressTool } from "./comment.ts";
import { SelectModeTool } from "./selectMode.ts";
import type { ToolContext } from "./server.ts";

function fixture(pr = false, max = 0) {
  const updateComment = vi.fn().mockResolvedValue({ data: { id: 8, body: "result", html_url: "url" } });
  const get = vi.fn();
  const state = initToolState({ owner: "org", name: "app", dir: ".", progressComment: undefined });
  state.agent = "codex";
  state.progressComment = { type: "issue", id: 8 };
  const ctx = {
    agentId: "codex", toolState: state, repo: { owner: "org", name: "app" },
    modes: computeModes("codex", false, max), modeInstructions: { Review: "Check structure too." },
    payload: { type: "task", event: { trigger: "issue_comment_created", issue_number: 1, ...(pr ? { is_pr: true } : {}) } },
    octokit: { rest: { issues: { updateComment }, pulls: { get } } },
  } as unknown as ToolContext;
  return { ctx, state, updateComment, get,
    select: async (mode = "Review") => JSON.stringify(await SelectModeTool(ctx).execute({ mode }, {} as never)),
    post: () => ReportProgressTool(ctx).execute({ body: "This proposal addresses the reported issue." }, {} as never),
    issues: () => collectPostRunIssues(ctx as unknown as AgentRunContext),
  };
}

it("requires a real issue comment when Review mode is selected on an issue", async () => {
  const run = fixture();
  expect(await run.select()).toContain("Review requested on an issue");
  const pending = await run.issues();
  expect(pending.unsubmittedReview).toBe("ReviewOnIssue");
  expect(pending.reviewCoverage).toBeUndefined();
  expect(buildPostRunPrompt(pending)).toContain("report_progress");
  run.updateComment.mockRejectedValueOnce(new Error("not posted"));
  expect(await run.post()).toHaveProperty("isError", true);
  expect((await run.issues()).unsubmittedReview).toBe("ReviewOnIssue");
  await run.post();
  expect(await run.issues()).toEqual({});
  expect(run.get).not.toHaveBeenCalled();
});

it.each(["PR comment", "issue with PR checkout", "review dispatch"])("preserves the PR coverage gate for %s", async kind => {
  const run = fixture(kind === "PR comment");
  if (kind === "issue with PR checkout") primaryRepoState(run.state).checkoutSha = "head";
  if (kind === "review dispatch") run.ctx.payload.type = "review";
  expect(await run.select()).not.toContain("Review requested on an issue");
  expect(await run.post()).toHaveProperty("isError", true);
  expect(run.updateComment).not.toHaveBeenCalled();
  expect(await run.issues()).toMatchObject({ unsubmittedReview: "Review", reviewCoverage: expect.stringContaining("checkout_pr") });
});

it("links a submitted PR review back to the requesting issue without dispatching a PR for the issue number", async () => {
  const run = fixture();
  await run.select();
  run.state.review = { id: 9, nodeId: "node", reviewedSha: "reviewed" };
  const url = "https://github.com/org/app/pull/42#pullrequestreview-9";
  run.state.approval = { wouldApprove: false, sha: "reviewed", url };
  await postReviewCleanup(run.ctx);
  expect(run.updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 8, body: expect.stringContaining(url) }));
  expect(run.state.finalSummaryWritten).toBe(true);
  expect(run.get).not.toHaveBeenCalled();
});

it.each(["Review", "IncrementalReview"])("keeps maintainer guidance, review evidence and verdict responsibility in %s", async mode => {
  const solo = await fixture(true).select(mode);
  expect(solo).toContain("Check structure too.");
  expect(solo).toContain("priority over the generic checklist");
  expect(solo).toContain("Infer the problem and intended behavior");
  expect(solo).toContain("Calibrate each verified finding");
  expect(solo).toContain("unapproved while any actionable finding remains open");
  expect(solo).not.toMatch(/retry the same call to proceed|one-time diff-coverage|independent severity check|Fix.button/);
  if (mode === "IncrementalReview") expect(solo).toContain("prfrog[bot]");
  const team = await fixture(true, 3).select(mode);
  expect(team).toContain("independent severity check");
  expect(team).toContain("Withhold your own verdict");
});
