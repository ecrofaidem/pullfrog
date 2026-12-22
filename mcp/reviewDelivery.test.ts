import { expect, it, vi } from "vitest";
import { initToolState, primaryRepoState } from "../toolState.ts";
import { addTools } from "./shared.ts";
import { CreatePullRequestReviewTool, MAX_EMPTY_COMMENT_REFUSALS, recoverReview } from "./review.ts";
import type { ToolContext } from "./server.ts";

const posted = { id: 8, commit_id: "head", node_id: "node", state: "APPROVED" };
const lost = Object.assign(new Error("lost response"), { status: 502 });
const approve = { pull_number: 1, body: "", approved: true };

function fixture() {
  const toolState = initToolState({ owner: "owner", name: "test", dir: ".", progressComment: undefined });
  primaryRepoState(toolState).checkoutSha = "head";
  const pulls = {
    get: vi.fn().mockResolvedValue({ data: { head: { sha: "head" }, user: { login: "author" } } }),
    createReview: vi.fn().mockResolvedValue({ data: { id: 8 } }),
    submitReview: vi.fn().mockResolvedValue({ data: posted }),
    getReview: vi.fn().mockResolvedValue({ data: posted }),
    deletePendingReview: vi.fn().mockResolvedValue({}),
  };
  const paginate = vi.fn().mockResolvedValue([{ filename: "file", patch: "@@ -0,0 +1 @@\n+old" }]);
  const ctx = {
    repo: { owner: "owner", name: "test" }, toolState, prApproveEnabled: true,
    payload: { event: { issue_number: 1 } },
    octokit: { rest: { pulls }, paginate, graphql: vi.fn().mockResolvedValue({ repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } }) },
  } as unknown as ToolContext;
  const tool = CreatePullRequestReviewTool(ctx);
  return { ctx, pulls, paginate, toolState, submit: (input: Parameters<typeof tool.execute>[0]) => tool.execute(input, {} as never) };
}

it("adopts a posted approval by exact ID and SHA after a dropped response", async () => {
  const { pulls, toolState, submit } = fixture();
  pulls.submitReview.mockRejectedValueOnce(lost);
  expect(await submit(approve)).not.toHaveProperty("isError", true);
  expect(pulls.getReview).toHaveBeenCalledWith({ owner: "owner", repo: "test", pull_number: 1, review_id: 8 });
  expect(pulls.deletePendingReview).not.toHaveBeenCalled();
  expect(pulls.createReview).toHaveBeenCalledTimes(1);
  expect(toolState.approval).toMatchObject({ sha: "head", wouldApprove: true });
  expect(toolState.review?.id).toBe(8);
});

it.each([{ commit_id: "other" }, { id: 9 }, { state: "DISMISSED" }, { state: "COMMENTED" }])("refuses to infer publication when the returned review differs %j", async mismatch => {
  const { ctx, pulls, toolState, submit } = fixture();
  pulls.submitReview.mockRejectedValueOnce(lost);
  pulls.getReview.mockResolvedValue({ data: { ...posted, ...mismatch } });
  expect(await submit(approve)).toHaveProperty("isError", true);
  await expect(recoverReview(ctx)).rejects.toThrow();
  expect(toolState.approval).toBeUndefined();
  expect(toolState.review).toBeUndefined();
  expect(pulls.deletePendingReview).not.toHaveBeenCalled();
});

it("checks a failed lookup again before accepting a new submission", async () => {
  const { pulls, submit, toolState } = fixture();
  pulls.submitReview.mockRejectedValueOnce(lost);
  pulls.getReview.mockRejectedValueOnce(lost);
  expect(await submit(approve)).toHaveProperty("isError", true);
  expect(toolState.approval).toBeUndefined();
  expect(await submit(approve)).not.toHaveProperty("isError", true);
  expect(pulls.createReview).toHaveBeenCalledTimes(1);
  expect(toolState.approval?.wouldApprove).toBe(true);
});

it("keeps the review as a comment if GitHub refuses a binding verdict", async () => {
  const { pulls, submit, toolState } = fixture();
  pulls.submitReview.mockRejectedValueOnce(Object.assign(new Error("cannot approve without explicit repository access"), { status: 422 }))
    .mockResolvedValueOnce({ data: { ...posted, state: "COMMENTED" } });
  expect(await submit({ ...approve, body: "> ✅ No new issues found." })).not.toHaveProperty("isError", true);
  expect(pulls.submitReview).toHaveBeenLastCalledWith(expect.objectContaining({ review_id: 8, event: "COMMENT", body: expect.stringMatching(/No new issues found[\s\S]*requires explicit/) }));
  expect(toolState.approval?.wouldApprove).toBe(false);
  expect(pulls.createReview).toHaveBeenCalledTimes(1);
});

it("only clears a verified pending draft after a validation error", async () => {
  const { pulls, submit, toolState } = fixture();
  pulls.submitReview.mockRejectedValueOnce(Object.assign(new Error("bad target"), { status: 422 }));
  pulls.getReview.mockResolvedValue({ data: { ...posted, state: "PENDING" } });
  expect(await submit(approve)).toHaveProperty("isError", true);
  expect(pulls.deletePendingReview).toHaveBeenCalledWith(expect.objectContaining({ review_id: 8 }));
  expect(toolState.reviewDraft).toBeUndefined();
  expect(toolState.approval).toBeUndefined();
});

it("rejects empty inline comments but includes an empty replacement as a deletion", async () => {
  const { pulls, submit } = fixture();
  const comment = { path: "file", line: 1, body: " " };
  expect(await submit({ ...approve, comments: [comment] })).toHaveProperty("isError", true);
  expect(pulls.createReview).not.toHaveBeenCalled();
  expect(await submit({ ...approve, comments: [{ ...comment, suggestion: "" }] })).not.toHaveProperty("isError", true);
  expect(pulls.createReview).toHaveBeenCalledWith(expect.objectContaining({
    comments: [expect.objectContaining({ body: expect.stringContaining("```suggestion\n\n```") })],
  }));
});

it("recovers its own draft after GitHub loses the create response", async () => {
  const { pulls, submit, paginate } = fixture();
  pulls.createReview.mockRejectedValueOnce(lost);
  paginate.mockImplementation(async () => [{
    ...posted, state: "PENDING", user: { login: "prfrog[bot]" }, body: pulls.createReview.mock.calls[0]![0].body,
  }]);
  expect(await submit(approve)).not.toHaveProperty("isError", true);
  expect(pulls.createReview).toHaveBeenCalledTimes(1);
  expect(pulls.deletePendingReview).not.toHaveBeenCalled();
  expect(pulls.submitReview).toHaveBeenCalledWith(expect.objectContaining({ review_id: 8, event: "APPROVE" }));
});

it("blocks a concurrent MCP submission until the first write settles", async () => {
  const { ctx, pulls, toolState } = fixture();
  const addTool = vi.fn();
  addTools(ctx, { addTool } as never, [CreatePullRequestReviewTool(ctx)]);
  const tool = addTool.mock.calls[0]![0];
  const pending = tool.execute(approve, {});
  expect(toolState.writesInFlight?.size).toBe(1);
  expect(await tool.execute(approve, {})).toHaveProperty("isError", true);
  expect(await pending).not.toHaveProperty("isError", true);
  expect(toolState.writesInFlight?.size).toBe(0);
  expect(pulls.createReview).toHaveBeenCalledTimes(1);
});

it("keeps a second submission on the old revision until checkout actually moves", async () => {
  const { pulls, submit, toolState } = fixture();
  pulls.get.mockResolvedValue({ data: { head: { sha: "new" }, user: { login: "author" } } });
  pulls.submitReview.mockResolvedValue({ data: { ...posted, state: "COMMENTED" } });
  expect(await submit(approve)).not.toHaveProperty("isError", true);
  expect(primaryRepoState(toolState).checkoutSha).toBe("head");
  expect(primaryRepoState(toolState).beforeSha).toBe("head");
  expect(await submit(approve)).not.toHaveProperty("isError", true);
  expect(pulls.createReview).toHaveBeenCalledTimes(1);
});

it("bounds empty inline retries and delivers the intact feedback without a binding verdict", async () => {
  const { pulls, toolState, submit } = fixture();
  const comments = [{ path: "file", line: 2, body: " " }, { path: "file", line: 1, body: "Check this path." }];
  const input = { ...approve, body: "> ℹ️ See the inline feedback.", comments };
  for (let n = 0; n < MAX_EMPTY_COMMENT_REFUSALS; n++) expect(await submit(input)).toHaveProperty("isError", true);
  expect(pulls.get).not.toHaveBeenCalled();
  expect(await submit({ ...approve, comments: comments.slice(0, 1) })).toHaveProperty("isError", true);
  expect(pulls.createReview).not.toHaveBeenCalled();
  pulls.submitReview.mockResolvedValueOnce({ data: { ...posted, state: "COMMENTED" } });
  expect(await submit(input)).not.toHaveProperty("isError", true);
  expect(pulls.createReview).toHaveBeenCalledWith(expect.objectContaining({
    comments: [expect.objectContaining({ body: "Check this path." })],
  }));
  expect(pulls.submitReview).toHaveBeenCalledWith(expect.objectContaining({
    event: "COMMENT", body: expect.stringMatching(/See the inline feedback[\s\S]*file:2[\s\S]*missing comment text/),
  }));
  expect(toolState.approval?.wouldApprove).toBe(false);
});
