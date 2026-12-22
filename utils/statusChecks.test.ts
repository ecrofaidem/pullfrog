import { expect, it, vi } from "vitest";
import type { ToolContext } from "../mcp/server.ts";
import { initToolState, primaryRepoState } from "../toolState.ts";
import { reportStatusChecks } from "./statusChecks.ts";

function run(mode = "Review") {
  const state = initToolState({ owner: "org", name: "app", dir: ".", progressComment: undefined });
  state.selectedMode = mode;
  const primary = primaryRepoState(state);
  Object.assign(primary, { issueNumber: 7, checkoutSha: "checkout", beforeSha: "previous" });
  const create = vi.fn().mockResolvedValue({});
  const update = vi.fn().mockResolvedValue({ data: { head_sha: "dispatched" } });
  const listForRef = vi.fn().mockResolvedValue({ data: { check_runs: [] } });
  const get = vi.fn().mockResolvedValue({ data: { head: { sha: "moved" } } });
  const graphql = vi.fn().mockResolvedValue({ repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } });
  const payload = { event: { is_pr: true, issue_number: 7 }, runStatusCheck: true, approvalCheck: false, checkRun: { id: "8" } as { id: string } | undefined };
  const ctx = { toolState: state, repo: { owner: "org", name: "app" }, payload, octokit: { graphql, rest: { pulls: { get }, checks: { create, update, listForRef } } } } as unknown as ToolContext;
  return { payload, state, primary, get, graphql, create, update, listForRef, finish: (runSucceeded = true) => reportStatusChecks(ctx, { runSucceeded }) };
}

it("completes the dispatched check and posts both checks on the reviewed commit, even if HEAD changed again", async () => {
  const r = run();
  r.payload.approvalCheck = true;
  r.state.approval = { wouldApprove: false, sha: "reviewed" };
  r.listForRef.mockResolvedValueOnce({ data: { check_runs: [{ app: { slug: "github-actions" } }] } });
  await r.finish();
  expect(r.state.finalizedCheckRunId).toBe(8);
  expect(r.update).toHaveBeenCalledWith(expect.objectContaining({ check_run_id: 8, conclusion: "success" }));
  expect(r.create.mock.calls.map(([c]) => [c.name, c.head_sha, c.conclusion])).toEqual([
    ["pullfrog", "reviewed", "success"],
    ["pullfrog-approval", "reviewed", "failure"],
  ]);
  expect(r.get).not.toHaveBeenCalled();
});

it("leaves a failed check update for the server to recover", async () => {
  const r = run();
  r.update.mockRejectedValueOnce(new Error("network"));
  await r.finish();
  expect(r.state.finalizedCheckRunId).toBeUndefined();
});

it.each(["failed", "same head", "existing", "bare checkout", "other PR", "task", "lookup error"])("does not copy a check for %s", async kind => {
  const r = run(kind === "task" ? "Task" : "Review");
  if (kind !== "bare checkout") r.state.approval = { wouldApprove: true, sha: kind === "same head" ? "dispatched" : "reviewed" };
  if (kind === "other PR") r.primary.issueNumber = 9;
  if (kind === "existing") r.listForRef.mockResolvedValueOnce({ data: { check_runs: [{ app: { slug: "prfrog" }, status: "in_progress" }] } });
  if (kind === "lookup error") r.listForRef.mockRejectedValueOnce(new Error("network"));
  await r.finish(kind !== "failed");
  expect(r.update).toHaveBeenCalledOnce();
  expect(r.create).not.toHaveBeenCalled();
});

it("uses the reviewed commit on older dispatches and does not infer a review from a checkout", async () => {
  const r = run();
  r.payload.checkRun = undefined;
  await r.finish();
  expect(r.create).not.toHaveBeenCalled();
  r.state.approval = { wouldApprove: true, sha: "earlier" };
  await r.finish();
  expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ head_sha: "earlier" }));
  expect(r.get).not.toHaveBeenCalled();
});

it.each(["prfrog", "external-app"])("only carries approval from a known reviewer (%s)", async slug => {
  const r = run("IncrementalReview");
  r.state.noReviewNeededSha = "checkout";
  r.payload.approvalCheck = true;
  r.listForRef.mockImplementation(async ({ ref }) => ({ data: { check_runs: ref === "previous" ? [{ app: { slug }, conclusion: "success" }] : [] } }));
  await r.finish();
  expect(r.create).toHaveBeenCalledTimes(slug === "prfrog" ? 2 : 1);
  expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ name: "pullfrog", head_sha: "checkout" }));
  if (slug === "prfrog") expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ name: "pullfrog-approval", conclusion: "success", head_sha: "checkout" }));
});
