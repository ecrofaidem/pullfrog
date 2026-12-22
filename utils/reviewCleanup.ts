import * as yes from "yes";
import { isIssueTarget, type WriteablePayload } from "../external.ts";
import { reportProgress } from "../mcp/comment.ts";
import type { ToolContext } from "../mcp/server.ts";
import { primaryRepoState } from "../toolState.ts";
import { log } from "./cli.ts";
import { isTransientOctokitError } from "./isTransientNetworkError.ts";
import { patchWorkflowRunFields } from "./patchWorkflowRunFields.ts";

const RE_REVIEW_PREAMBLE =
  "Incrementally re-review the new commits on this pull request. Use the IncrementalReview mode.";

export async function postReviewCleanup(ctx: ToolContext): Promise<void> {
  const { review, selectedMode, noReviewNeededSha } = ctx.toolState;
  const primary = primaryRepoState(ctx.toolState);
  const skipped = !review && selectedMode === "IncrementalReview" &&
    noReviewNeededSha && noReviewNeededSha === primary.checkoutSha;
  if (!review && !skipped) return;
  delete ctx.toolState.review;
  if (isIssueTarget(ctx.payload.event)) {
    const url = ctx.toolState.approval?.url;
    if (review && url) {
      ctx.toolState.todoTracker?.cancel();
      await ctx.toolState.todoTracker?.settled();
      const result = await reportProgress(ctx, { body: `[View the submitted review](${url})` });
      if (result.action !== "skipped") ctx.toolState.finalSummaryWritten = true;
    }
    return;
  }
  if (primary.issueNumber && primary.issueNumber !== ctx.payload.event.issue_number) return;
  const reviewedCommitSha = review ? review.reviewedSha : noReviewNeededSha;
  await patchWorkflowRunFields(ctx, {
    ...(review ? { reviewNodeId: review.nodeId } : { reviewSkipped: true }),
    ...(reviewedCommitSha ? { reviewedCommitSha } : {}),
    ...(primary.checkoutSize && primary.checkoutSize.sha === reviewedCommitSha ? { reviewedLines: primary.checkoutSize.lines } : {}),
  });
  if (reviewedCommitSha && !ctx.payload.serverManagedReviews) {
    await dispatchFollowUpReReview(ctx, reviewedCommitSha).catch(error => {
      log.debug(`follow-up re-review dispatch failed: ${error}`);
    });
  }
}

async function dispatchFollowUpReReview(ctx: ToolContext, reviewedSha: string): Promise<void> {
  const issueNumber = ctx.payload.event.issue_number;
  if (!issueNumber) return;

  const pr = await ctx.octokit.rest.pulls.get({
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: issueNumber,
  });

  if (pr.data.head.sha === reviewedSha) return;
  if (pr.data.state !== "open") return;
  if (pr.data.draft && !ctx.reviewDrafts) return;

  log.info(
    `safety net: pr HEAD moved from ${reviewedSha.slice(0, 7)} to ${pr.data.head.sha.slice(0, 7)} ` +
      `and agent did not review inline — dispatching follow-up re-review`
  );

  const event: WriteablePayload["event"] = {
    trigger: "pull_request_synchronize",
    issue_number: issueNumber,
    is_pr: true,
    title: pr.data.title,
    body: null,
    branch: pr.data.head.ref,
    before_sha: reviewedSha,
    silent: true,
  };
  if (ctx.payload.event.threadAuthorPermission) event.threadAuthorPermission = ctx.payload.event.threadAuthorPermission;
  if (ctx.payload.event.authorPermission) {
    event.authorPermission = ctx.payload.event.authorPermission;
  }

  const payload: WriteablePayload = {
    "~pullfrog": true,
    version: ctx.payload.version,
    model: ctx.payload.model,
    effort: ctx.payload.effort,
    prompt: "",
    eventInstructions: RE_REVIEW_PREAMBLE,
    event,
  };

  await yes.mutation({
    run: () =>
      ctx.octokit.rest.actions.createWorkflowDispatch({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        workflow_id: getCurrentWorkflowFilename(),
        ref: pr.data.base.repo.default_branch,
        inputs: { prompt: JSON.stringify(payload) },
      }),
    name: "reReviewDispatch",
    retry: (error, attempt) =>
      isTransientOctokitError(error) ? yes.delay([500, 2000], attempt) : -1,
  })();
}

/**
 * derive the running workflow's filename from `GITHUB_WORKFLOW_REF`, which has the form
 * `<owner>/<repo>/.github/workflows/<filename>@<ref>` (e.g. `.../pullfrog.yaml@refs/heads/main`).
 * falls back to `pullfrog.yml` if the env var is missing or malformed (shouldn't happen in CI).
 */
function getCurrentWorkflowFilename(): string {
  const ref = process.env.GITHUB_WORKFLOW_REF ?? "";
  const match = ref.match(/\/([^/]+)@/);
  return match?.[1] ?? "pullfrog.yml";
}
