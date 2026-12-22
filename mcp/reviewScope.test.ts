import { expect, it, vi } from "vitest";
import { initToolState, primaryRepoState } from "../toolState.ts";
import { countOutstandingPullfrogThreads } from "../utils/outstandingThreads.ts";
import { CreateCommentTool, EditCommentTool, ReplyToReviewCommentTool } from "./comment.ts";
import { IssueTool } from "./issue.ts";
import { AddLabelsTool, RemoveLabelsTool } from "./labels.ts";
import { CreatePullRequestTool, UpdatePullRequestBodyTool } from "./pr.ts";
import { CreatePullRequestReviewTool } from "./review.ts";
import { ResolveReviewThreadTool } from "./reviewComments.ts";
import type { ToolContext } from "./server.ts";

function fixture(authorPermission = "read") {
  const graphql = vi.fn();
  const getComment = vi.fn();
  const write = vi.fn().mockResolvedValue({ data: { id: 8, body: "result" } });
  const state = initToolState({ owner: "org", name: "app", dir: ".", progressComment: undefined });
  const ctx = {
    toolState: state, repo: { owner: "org", name: "app" },
    payload: { event: { trigger: "pull_request_synchronize", authorPermission, issue_number: 1, is_pr: true } },
    octokit: { graphql, rest: { issues: { createComment: write, updateComment: write, getComment, addLabels: write, create: write }, pulls: { create: write, update: write } } },
  } as unknown as ToolContext;
  return { ctx, state, graphql, getComment, write };
}

it("scopes writes to the original thread even after checking out a different PR", async () => {
  const { ctx, state, write } = fixture("none");
  primaryRepoState(state).issueNumber = 2;
  for (const [tool, input] of [
    [CreateCommentTool(ctx), { issueNumber: 2, body: "reply" }],
    [ReplyToReviewCommentTool(ctx), { pull_number: 2, comment_id: 3, body: "reply" }],
    [CreatePullRequestReviewTool(ctx), { pull_number: 2, body: "feedback" }],
    [UpdatePullRequestBodyTool(ctx), { pull_number: 2, body: "update" }],
    [AddLabelsTool(ctx), { issue_number: 1, labels: ["test"] }],
    [RemoveLabelsTool(ctx), { issue_number: 1, labels: ["test"] }],
    [IssueTool(ctx), { title: "title", body: "body" }],
    [CreatePullRequestTool(ctx), { title: "title", body: "body" }],
  ] as const) {
    const result = await tool.execute(input as never, {} as never);
    expect(JSON.stringify(result), tool.name).toContain("without write access");
  }
  expect(write).not.toHaveBeenCalled();
  await CreateCommentTool(ctx).execute({ issueNumber: 1, body: "reply" }, {} as never);
  expect(write).toHaveBeenCalledOnce();
});

it("checks both ownership and target on edits and preserves maintainer tasks", async () => {
  const { ctx, getComment, write } = fixture();
  for (const [issue, type, permitted] of [[1, "User", false], [2, "Bot", false], [1, "Bot", true]] as const) {
    getComment.mockResolvedValueOnce({ data: { issue_url: `https://api.github.com/repos/org/app/issues/${issue}`, user: { login: "prfrog", type } } });
    const result = await EditCommentTool(ctx).execute({ commentId: 7, body: "updated" }, {} as never);
    expect(Boolean((result as { isError?: boolean }).isError)).toBe(!permitted);
  }
  expect(write).toHaveBeenCalledOnce();
  const trusted = fixture("write");
  await CreateCommentTool(trusted.ctx).execute({ issueNumber: 2, body: "reply" }, {} as never);
  expect(trusted.write).toHaveBeenCalledOnce();
});

it.each(["own", "different repository", "different pull", "human", "other bot"])("checks the root author and PR before retiring a finding (%s)", async kind => {
  const { ctx, state, graphql } = fixture("write");
  state.selectedMode = "IncrementalReview";
  graphql.mockResolvedValueOnce({ node: {
    pullRequest: { number: kind === "different pull" ? 2 : 1, repository: { nameWithOwner: kind === "different repository" ? "other/app" : "Org/App" } },
    comments: { nodes: [{ author: { login: kind === "other bot" ? "another" : "prfrog", __typename: kind === "human" ? "User" : "Bot" } }] },
  } }).mockResolvedValueOnce({ resolveReviewThread: { thread: { id: "thread", isResolved: true } } });
  const result = await ResolveReviewThreadTool(ctx).execute({ thread_id: "thread" }, {} as never);
  expect(graphql).toHaveBeenCalledTimes(kind === "own" ? 2 : 1);
  expect(Boolean((result as { isError?: boolean }).isError)).toBe(kind !== "own");
});

it("counts bot roots across pages and refuses a verdict when the query is incomplete", async () => {
  const { ctx, graphql } = fixture();
  const page = (type: string, next: boolean) => ({ repository: { pullRequest: { reviewThreads: {
    nodes: [{ isResolved: false, comments: { nodes: [{ author: { login: "prfrog", __typename: type } }] } }],
    pageInfo: { hasNextPage: next, endCursor: next ? "next" : null },
  } } } });
  graphql.mockResolvedValueOnce(page("User", true)).mockResolvedValueOnce(page("Bot", false)).mockResolvedValueOnce({});
  expect(await countOutstandingPullfrogThreads(ctx, 1)).toBe(1);
  await expect(countOutstandingPullfrogThreads(ctx, 1)).rejects.toThrow("Cannot verify");
  graphql.mockResolvedValue(page("Bot", true));
  await expect(countOutstandingPullfrogThreads(ctx, 1)).rejects.toThrow("all pages");
});
