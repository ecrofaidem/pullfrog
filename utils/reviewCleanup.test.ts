import { beforeEach, expect, it, vi } from "vitest";
import type { ToolContext } from "../mcp/server.ts";
import { initToolState, primaryRepoState } from "../toolState.ts";
import { postReviewCleanup } from "./reviewCleanup.ts";

const patch = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./patchWorkflowRunFields.ts", () => ({ patchWorkflowRunFields: patch }));
beforeEach(() => { patch.mockClear(); });

it.each(["published", "skipped", "failed", "different revision", "different PR"])(
  "leaves follow-ups to the dispatcher and reports only a completed revision (%s)", async result => {
    const sha = "a".repeat(40);
    const toolState = initToolState({ owner: "team", name: "app", dir: ".", progressComment: undefined });
    toolState.selectedMode = "IncrementalReview";
    Object.assign(primaryRepoState(toolState), { checkoutSha: sha, issueNumber: result === "different PR" ? 9 : 8 });
    primaryRepoState(toolState).checkoutSize = { sha: result === "skipped" ? "older" : sha, lines: 14 };
    const get = vi.fn();
    const ctx = {
      toolState, payload: { serverManagedReviews: true, event: { issue_number: 8, is_pr: true } },
      octokit: { rest: { pulls: { get } } },
    } as unknown as ToolContext;
    if (result === "published" || result === "different PR") toolState.review = { id: 2, nodeId: "node", reviewedSha: sha };
    if (result === "skipped") toolState.noReviewNeededSha = sha;
    if (result === "different revision") toolState.noReviewNeededSha = "b".repeat(40);
    await postReviewCleanup(ctx);
    expect(get).not.toHaveBeenCalled();
    if (result === "published") expect(patch).toHaveBeenCalledWith(ctx, { reviewNodeId: "node", reviewedCommitSha: sha, reviewedLines: 14 });
    else if (result === "skipped") expect(patch).toHaveBeenCalledWith(ctx, { reviewSkipped: true, reviewedCommitSha: sha });
    else expect(patch).not.toHaveBeenCalled();
  },
);
