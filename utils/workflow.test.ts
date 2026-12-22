import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OctokitWithPlugins } from "./github.ts";
import { resolveRunTimeout, TIMEOUT_DISABLED } from "./time.ts";
import { resolveDeadline, resolveRun } from "./workflow.ts";

const getContent = vi.fn();
const listJobsForWorkflowRun = vi.fn();
const octokit = { rest: { repos: { getContent }, actions: { listJobsForWorkflowRun } } } as unknown as OctokitWithPlugins;
const job = { id: 21, runner_name: "one", name: "review", status: "in_progress",
  started_at: "2026-01-01T10:00:00Z", steps: [{ status: "in_progress", started_at: "2026-01-01T10:02:00Z" }] };
const workflow = (yaml: string) => ({ data: { type: "file", content: Buffer.from(yaml).toString("base64") } });

beforeEach(() => {
  vi.stubEnv("GITHUB_RUN_ID", "45");
  vi.stubEnv("GITHUB_REPOSITORY", "owner/project");
  vi.stubEnv("GITHUB_WORKFLOW_REF", "owner/project/.github/workflows/review.yml@refs/heads/main");
  vi.stubEnv("GITHUB_WORKFLOW_SHA", "revision");
  vi.stubEnv("GITHUB_JOB", "review");
  vi.stubEnv("GITHUB_ACTION", "run");
  vi.stubEnv("GITHUB_ACTION_REPOSITORY", "ecrofaidem/pullfrog");
  vi.stubEnv("RUNNER_NAME", "one");
  listJobsForWorkflowRun.mockResolvedValue({ data: { jobs: [{ ...job, id: 20, runner_name: "two" }, job] } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

it("uses the current workflow revision and active step even when our timer is disabled", async () => {
  getContent.mockResolvedValue(workflow(`jobs:
  review:
    timeout-minutes: 360
    steps:
      - uses: ecrofaidem/pullfrog@main
        timeout-minutes: 45`));
  const result = await resolveRun({ octokit });
  expect(getContent).toHaveBeenCalledWith({ owner: "owner", repo: "project", path: ".github/workflows/review.yml", ref: "revision" });
  expect(result).toEqual({ runId: 45, jobId: "21", jobLimit: {
    at: Date.parse("2026-01-01T10:46Z"), scope: "step", minutes: 45,
  } });
  expect(resolveDeadline({ runTimeout: resolveRunTimeout(TIMEOUT_DISABLED), jobLimit: result.jobLimit })?.message)
    .toContain("step's timeout-minutes: 45");
});

it("uses the earliest deadline including time spent setting up the agent", async () => {
  vi.useFakeTimers().setSystemTime(new Date("2026-01-01T10:03Z"));
  getContent.mockResolvedValue(workflow("jobs: {review: {timeout-minutes: 20, steps: [{id: run, timeout-minutes: 19}]}}"));
  const { jobLimit } = await resolveRun({ octokit });
  expect(jobLimit?.scope).toBe("job");
  expect(resolveDeadline({ runTimeout: resolveRunTimeout("30m"), jobLimit })?.at).toBe(Date.parse("2026-01-01T10:19Z"));
  expect(resolveDeadline({ runTimeout: resolveRunTimeout("10m"), jobLimit })?.at).toBe(Date.parse("2026-01-01T10:13Z"));
});

it("keeps the job link when workflow access is denied or limits are expressions", async () => {
  getContent.mockRejectedValueOnce(new Error("403")).mockResolvedValueOnce(workflow("jobs: {review: {timeout-minutes: 'dynamic'}}"));
  for (let i = 0; i < 2; i++) expect(await resolveRun({ octokit })).toEqual({ runId: 45, jobId: "21", jobLimit: undefined });
  expect(resolveDeadline({ runTimeout: undefined, jobLimit: undefined })).toBeUndefined();
  expect(resolveRunTimeout("999999h")).toMatchObject({ invalid: true, ms: 3_600_000 });
});

it("does not use a different job when the runner cannot be identified", async () => {
  vi.stubEnv("RUNNER_NAME", undefined);
  expect((await resolveRun({ octokit })).jobId).toBeUndefined();
  listJobsForWorkflowRun.mockResolvedValue({ data: { jobs: [job] } });
  expect((await resolveRun({ octokit })).jobId).toBe("21");
});
