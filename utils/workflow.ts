import { parse } from "yaml";
import { z } from "zod";
import { log } from "./cli.ts";
import type { OctokitWithPlugins } from "./github.ts";
import type { resolveRunTimeout } from "./time.ts";

interface ResolveRunParams {
  octokit: OctokitWithPlugins;
}

export interface JobLimit {
  at: number;
  scope: "job" | "step";
  minutes: number;
}

export interface ResolveRunResult {
  runId: number | undefined;
  jobId: string | undefined;
  jobLimit: JobLimit | undefined;
}

type WorkflowJob = Awaited<
  ReturnType<OctokitWithPlugins["rest"]["actions"]["listJobsForWorkflowRun"]>
>["data"]["jobs"][number];

const CANCEL_MARGIN_MS = 60_000;

const timeoutMinutes = z.number().positive().optional().catch(undefined);
const optionalString = z.string().optional().catch(undefined);
const WorkflowFile = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      "timeout-minutes": timeoutMinutes,
      steps: z
        .array(
          z.object({ id: optionalString, uses: optionalString, "timeout-minutes": timeoutMinutes })
        )
        .optional(),
    })
  ),
});

export async function resolveRun(params: ResolveRunParams): Promise<ResolveRunResult> {
  const runId = process.env.GITHUB_RUN_ID
    ? Number.parseInt(process.env.GITHUB_RUN_ID, 10)
    : undefined;
  const githubRepo = process.env.GITHUB_REPOSITORY;
  if (!githubRepo || !githubRepo.includes("/")) {
    throw new Error(`GITHUB_REPOSITORY env var must be set to "owner/repo", got: ${githubRepo}`);
  }
  const [owner, repo] = githubRepo.split("/");
  const none = { runId, jobId: undefined, jobLimit: undefined };

  if (!runId) return none;
  try {
    const jobs = await params.octokit.rest.actions.listJobsForWorkflowRun({
      owner,
      repo,
      run_id: runId,
      per_page: 100,
    });
    const running = jobs.data.jobs.filter(job => job.status === "in_progress");
    const runner = process.env.RUNNER_NAME;
    const matches = running.filter(job => runner ? job.runner_name === runner : job.name === process.env.GITHUB_JOB);
    const job = matches.length === 1 ? matches[0] : undefined;
    if (!job) return none;
    log.debug(`» found job ID: ${job.id}`);
    const jobLimit = await getJobLimit(params, job).catch((err) => {
      log.debug(`» job time limit lookup failed (run timer only): ${errorMessage(err)}`);
      return undefined;
    });
    return { runId, jobId: String(job.id), jobLimit };
  } catch (err) {
    log.debug(`» job lookup failed (no job link or job time limit): ${errorMessage(err)}`);
    return none;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function getJobLimit(
  params: ResolveRunParams,
  job: WorkflowJob
): Promise<JobLimit | undefined> {
  const workflowRef = /^([^/]+)\/([^/]+)\/(.+?)@/.exec(process.env.GITHUB_WORKFLOW_REF ?? "");
  const sha = process.env.GITHUB_WORKFLOW_SHA;
  const jobKey = process.env.GITHUB_JOB;
  if (!workflowRef || !sha || !jobKey) return undefined;
  const file = await params.octokit.rest.repos.getContent({
    owner: workflowRef[1],
    repo: workflowRef[2],
    path: workflowRef[3],
    ref: sha,
  });
  if (Array.isArray(file.data) || file.data.type !== "file") return undefined;
  const yaml = Buffer.from(file.data.content, "base64").toString();
  const jobConfig = WorkflowFile.safeParse(parse(yaml)).data?.jobs[jobKey];
  if (!jobConfig) return undefined;

  const actionRepo = process.env.GITHUB_ACTION_REPOSITORY?.toLowerCase();
  const steps = jobConfig.steps ?? [];
  const candidates = steps.filter(({ uses }) => {
    const target = uses?.toLowerCase();
    return actionRepo && (target?.startsWith(`${actionRepo}@`) || target?.startsWith(`${actionRepo}/`));
  });
  const step = steps.find(({ id }) => id && id === process.env.GITHUB_ACTION) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  const stepStartedAt = job.steps?.find((step) => step.status === "in_progress")?.started_at;
  const limits = [
    limitFrom({ scope: "job", minutes: jobConfig["timeout-minutes"], startedAt: job.started_at }),
    limitFrom({ scope: "step", minutes: step?.["timeout-minutes"], startedAt: stepStartedAt }),
  ].filter((limit) => limit !== undefined);
  return limits.sort((a, b) => a.at - b.at)[0];
}

function limitFrom(params: {
  scope: JobLimit["scope"];
  minutes: number | undefined;
  startedAt: string | null | undefined;
}): JobLimit | undefined {
  if (params.minutes === undefined || !params.startedAt) return undefined;
  const start = Date.parse(params.startedAt);
  const duration = params.minutes * 60_000;
  if (!Number.isFinite(start) || duration > 2_147_483_647) return undefined;
  return {
    at: start + duration - Math.min(CANCEL_MARGIN_MS, duration / 10),
    scope: params.scope,
    minutes: params.minutes,
  };
}

export function resolveDeadline(params: {
  runTimeout: ReturnType<typeof resolveRunTimeout>;
  jobLimit: JobLimit | undefined;
}) {
  const own = params.runTimeout && {
    at: Date.now() + params.runTimeout.ms,
    message: `agent run timed out after ${params.runTimeout.label}`,
  };
  const job = params.jobLimit && {
    at: params.jobLimit.at,
    message: `agent run timed out ahead of the ${params.jobLimit.scope}'s timeout-minutes: ${params.jobLimit.minutes}`,
  };
  if (!own || (job && job.at < own.at)) return job;
  return own;
}
