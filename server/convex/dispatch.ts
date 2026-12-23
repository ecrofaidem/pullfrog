// Turns GitHub webhook events into action runs. Dispatch policy lives here:
// which PRs get reviewed, who may summon the bot by comment, and what the
// action is told about the event.

import { v } from "convex/values";
import type { ActionCtx } from "./_generated/server";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { actionWorkflow, resolveActionVersion } from "./actionVersion";
import { buildEnvelope, buildRunEvent, type RunTrigger } from "./lib/envelope";
import { isBaseOnlyMerge } from "./lib/baseMerge";
import { hasIgnoreTag, isBot, mentionRequest, shouldIgnorePullRequestEvent } from "./reviewPolicy";
import {
  addReaction,
  collaboratorPermission,
  createCheckRun,
  createInstallationToken,
  dispatchWorkflow,
  finalizeCheckRun,
  findRepoInstallation,
  getPullRequest,
  getWorkflowRun,
  gh,
  type WorkflowRunInfo,
} from "./lib/github";
import { selectWebhook } from "./lib/webhookEvent";

/** the check-run name the action finalizes; it is also what branch protection matches on. */
const RUN_STATUS_CHECK_NAME = "pullfrog";

type Json = Record<string, any>;

export const handleEvent = internalAction({
  args: {
    event: v.string(),
    delivery: v.string(),
    payload: v.any(),
    retry: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<void> => {
    const payload = args.payload as Json;
    switch (args.event) {
      case "installation":
        return handleInstallation(ctx, payload);
      case "installation_repositories":
        return handleInstallationRepositories(ctx, payload);
      case "pull_request":
        return handlePullRequest(ctx, payload);
      case "issue_comment":
        return handleIssueComment(ctx, payload);
      case "workflow_run":
        try {
          await handleWorkflowRun(ctx, payload);
        } catch (error) {
          const retry = args.retry ?? 0;
          if (retry >= 2) throw error;
          const selected = selectWebhook(args.event, payload, actionWorkflow());
          if (!selected) return;
          // Lifecycle reconciliation is idempotent. Review dispatch and
          // installation deltas deliberately do not enter this retry path.
          await ctx.scheduler.runAfter(5_000 * 6 ** retry, internal.dispatch.handleEvent, {
            ...args,
            payload: selected.payload,
            retry: retry + 1,
          });
          console.warn(`Retrying workflow state for delivery ${args.delivery}: ${String(error)}`);
        }
        return;
      default:
        return;
    }
  },
});

// ── installation bookkeeping ─────────────────────────────────────────────────

async function recordInstallationFromPayload(ctx: ActionCtx, payload: Json): Promise<string> {
  const installation = payload.installation as Json;
  const owner = String(installation.account?.login ?? "");
  await ctx.runMutation(internal.repos.recordInstallation, {
    owner,
    installationId: Number(installation.id),
    isOrg: installation.account?.type === "Organization",
    repositorySelection: String(installation.repository_selection ?? "selected"),
    suspended: Boolean(installation.suspended_at),
  });
  return owner;
}

async function enableRepos(ctx: ActionCtx, owner: string, repos: Json[], enabled: boolean) {
  for (const repo of repos) {
    const name = String(repo.name ?? repo.full_name?.split("/")[1] ?? "");
    if (!name) continue;
    if (enabled) await ctx.runMutation(internal.repos.ensure, { owner, name });
    await ctx.runMutation(internal.repos.setEnabled, { owner, name, enabled });
  }
}

async function handleInstallation(ctx: ActionCtx, payload: Json) {
  const owner = String(payload.installation?.account?.login ?? "");
  if (payload.action === "deleted") {
    await ctx.runMutation(internal.repos.removeInstallation, { owner });
    await enableRepos(ctx, owner, (payload.repositories as Json[]) ?? [], false);
    return;
  }
  await recordInstallationFromPayload(ctx, payload);
  if (payload.action === "created") {
    await enableRepos(ctx, owner, (payload.repositories as Json[]) ?? [], true);
  }
}

async function handleInstallationRepositories(ctx: ActionCtx, payload: Json) {
  const owner = await recordInstallationFromPayload(ctx, payload);
  await enableRepos(ctx, owner, (payload.repositories_added as Json[]) ?? [], true);
  await enableRepos(ctx, owner, (payload.repositories_removed as Json[]) ?? [], false);
}

// ── review policy ────────────────────────────────────────────────────────────

function authorAllowed(repo: Doc<"repos">, login: string): boolean {
  if (repo.reviewAuthorsMode === "all") return true;
  return repo.reviewAuthors.includes(login.toLowerCase());
}

async function repoFor(ctx: ActionCtx, payload: Json): Promise<Doc<"repos"> | null> {
  const repository = payload.repository as Json;
  const owner = String(repository.owner?.login ?? "");
  const name = String(repository.name ?? "");
  if (!owner || !name) return null;
  const repo = await ctx.runMutation(internal.repos.ensure, {
    owner,
    name,
    defaultBranch: String(repository.default_branch ?? "main"),
  });
  return repo.enabled ? repo : null;
}

async function handlePullRequest(ctx: ActionCtx, payload: Json) {
  const action = String(payload.action);
  if (action === "closed") return handleDocsUpdate(ctx, payload);
  const triggers: Record<string, RunTrigger> = {
    opened: "pull_request_opened",
    ready_for_review: "pull_request_ready_for_review",
    synchronize: "pull_request_synchronize",
  };
  const trigger = triggers[action];
  if (!trigger) return;

  const repo = await repoFor(ctx, payload);
  if (!repo) return;
  const pr = payload.pull_request as Json;
  if (pr.draft) return;
  if (shouldIgnorePullRequestEvent(payload)) return;
  if (hasIgnoreTag(pr.body as string | null, repo.handle)) return;
  if (!authorAllowed(repo, String(pr.user.login))) return;
  if (trigger === "pull_request_synchronize" && !repo.reviewOnSynchronize) return;

  const number = Number(pr.number);
  // a push is reviewed as the delta since the last reviewed head, which is older than the
  // webhook's `before` when pushes in between were ignored. A PR nobody has reviewed yet
  // (ignored, or its author was not yet allowed) gets a full review instead.
  const reviewedHead =
    trigger === "pull_request_synchronize"
      ? await ctx.runQuery(internal.runs.lastReviewedHead, { owner: repo.owner, repo: repo.name, prNumber: number })
      : null;
  const prompt = reviewedHead
    ? `Re-read all of pull request #${number}, starting with changes since the previous review. Look for missed bugs even if the latest push is trivial.`
    : `Review pull request #${number}.`;

  await dispatchRun(ctx, {
    repo,
    trigger,
    kind: reviewedHead ? "incremental_review" : "review",
    issue: {
      number,
      title: String(pr.title ?? ""),
      author: String(pr.user.login),
      body: (pr.body as string | null) ?? null,
    },
    pr: {
      headRef: String(pr.head?.ref ?? ""),
      headSha: String(pr.head?.sha ?? ""),
      size: prSize(pr),
    },
    triggerer: String(payload.sender?.login ?? pr.user.login),
    // Automatic review eligibility grants the App no collaborator permissions.
    ...(isBot(pr.user) && isBot(payload.sender) ? { authorPermission: "none" as const } : {}),
    prompt,
    ...(reviewedHead ? { beforeSha: reviewedHead, baseSha: String(pr.base?.sha ?? "") } : {}),
  });
}

async function handleDocsUpdate(ctx: ActionCtx, payload: Json) {
  const repo = await repoFor(ctx, payload);
  const pr = payload.pull_request;
  if (!repo?.docsUpdateEnabled || !pr?.merged || pr.base?.ref !== repo.defaultBranch ||
      String(pr.head?.ref).startsWith("docs/auto-update-pr-") || hasIgnoreTag(pr.body, repo.handle)) return;
  if (!/^[0-9a-f]{40}$/.test(pr.merge_commit_sha)) throw new Error("Merged PR has no valid merge SHA");
  const installation = await findRepoInstallation(repo.owner, repo.name);
  if (!installation) throw new Error("Docs update repository has no App installation");
  const token = (await createInstallationToken(installation.id, { repositories: [repo.name] })).token;
  // Read every page. Renames out of an ignored path still have documentation impact.
  const ignored = (path: string) => !path.split("/").includes(".claude") &&
    (path.split("/").at(-1) === "README.md" || (path.endsWith(".md") && path.split("/").slice(0, -1).includes("docs")));
  let needsDocs = false;
  for (let page = 1; ; page++) {
    const files = await gh<Array<{ filename: string; previous_filename?: string }>>(
      `/repos/${repo.owner}/${repo.name}/pulls/${pr.number}/files?per_page=100&page=${page}`, { token });
    if (files.some((file) => !ignored(file.filename) || (file.previous_filename && !ignored(file.previous_filename)))) needsDocs = true;
    // GitHub caps this endpoint at 3,000 files. At that boundary defer the
    // decision to the complete local merge diff instead of trusting a prefix.
    if (page === 30) { needsDocs = true; break; }
    if (files.length < 100) break;
  }
  if (!needsDocs) return;
  await dispatchRun(ctx, {
    repo, token, kind: "docs_update", trigger: "pull_request_merged",
    issue: { number: pr.number, title: pr.title, body: null },
    pr: { headRef: repo.defaultBranch, headSha: pr.merge_commit_sha },
    triggerer: String(payload.sender?.login ?? pr.user.login),
    // Publication is owned by the runtime, not by the triggering user's role.
    authorPermission: "none",
    prompt: "Update the repository documentation for this merged pull request using DocsUpdate mode.",
    docs: { mergeSha: pr.merge_commit_sha, skill: repo.docsUpdateSkill ?? ".claude/skills/doc-update/SKILL.md" },
  });
}

async function handleIssueComment(ctx: ActionCtx, payload: Json) {
  if (payload.action !== "created") return;
  const issue = payload.issue as Json;
  if (!issue) return;
  const comment = payload.comment as Json;
  if (isBot(comment.user)) return;

  const repo = await repoFor(ctx, payload);
  if (!repo) return;
  const body = String(comment.body ?? "");
  const request = mentionRequest(body, repo.handle, Boolean(issue.pull_request));
  if (!request) return;
  const review = Boolean(issue.pull_request) && /^review\b/i.test(request);

  const installation = await findRepoInstallation(repo.owner, repo.name);
  if (!installation) return;
  const token = (await createInstallationToken(installation.id, { repositories: [repo.name] }))
    .token;

  const commenter = String(comment.user.login);
  const permission = await collaboratorPermission({
    token,
    owner: repo.owner,
    repo: repo.name,
    login: commenter,
  });
  if (!["admin", "maintain", "write"].includes(permission)) return;

  const number = Number(issue.number);
  const pr = issue.pull_request
    ? await getPullRequest({ token, owner: repo.owner, repo: repo.name, number })
    : undefined;
  if (review && pr?.draft) return;

  const target = pr ? `pull request #${number}` : `issue #${number}`;
  const branchInstruction =
    pr && pr.state !== "open"
      ? " If changes are requested, open a follow-up PR from the default branch because this PR is closed."
      : "";

  await addReaction({
    token,
    owner: repo.owner,
    repo: repo.name,
    commentId: Number(comment.id),
    content: "eyes",
  }).catch(() => undefined);

  await dispatchRun(ctx, {
    repo,
    trigger: "issue_comment_created",
    kind: review ? "review" : "task",
    issue: {
      number,
      title: pr?.title ?? String(issue.title ?? ""),
      author: String(issue.user?.login ?? ""),
      body: pr ? pr.body : (issue.body as string | null) ?? null,
    },
    ...(pr ? { pr: { headRef: pr.head.ref, headSha: pr.head.sha } } : {}),
    triggerer: commenter,
    prompt: review
      ? `Review pull request #${number}, as requested in the comment below.\n\n${body}`
      : `Handle the request below for ${target}.${branchInstruction}\n\n${body}`,
    commentId: Number(comment.id),
    token,
    authorPermission: permission,
  });
}

// ── dispatch ─────────────────────────────────────────────────────────────────

interface PrSize { additions: number; deletions: number; changedFiles: number }

/** the pull_request webhook carries the whole PR's size; other payloads do not. */
function prSize(pr: Json): PrSize | undefined {
  const [additions, deletions, changedFiles] = [pr.additions, pr.deletions, pr.changed_files];
  return [additions, deletions, changedFiles].every((n) => Number.isSafeInteger(n) && n >= 0)
    ? { additions, deletions, changedFiles } : undefined;
}

interface DispatchRunParams {
  repo: Doc<"repos">;
  trigger: RunTrigger;
  kind: string;
  issue: { number: number; title: string; body: string | null; author?: string };
  pr?: { headRef: string; headSha: string; size?: PrSize | undefined };
  triggerer: string;
  prompt: string;
  beforeSha?: string;
  baseSha?: string;
  commentId?: number;
  /** already-minted installation token and resolved permission, when the caller has them */
  token?: string;
  authorPermission?: Awaited<ReturnType<typeof collaboratorPermission>>;
  docs?: { mergeSha: string; skill: string };
}

async function dispatchRun(ctx: ActionCtx, params: DispatchRunParams) {
  const { repo, issue, pr } = params;
  let token = params.token;
  if (!token) {
    const installation = await findRepoInstallation(repo.owner, repo.name);
    if (!installation) {
      console.error(`no installation for ${repo.owner}/${repo.name}; cannot dispatch`);
      return;
    }
    token = (await createInstallationToken(installation.id, { repositories: [repo.name] })).token;
  }
  if (
    params.trigger === "pull_request_synchronize" &&
    pr &&
    (await isBaseOnlyMerge({
      token,
      owner: repo.owner,
      repo: repo.name,
      beforeSha: params.beforeSha ?? "",
      headSha: pr.headSha,
      baseSha: params.baseSha ?? "",
    }))
  ) {
    // Resolve the check on this SHA so repositories requiring it are not left waiting.
    try {
      if (repo.statusChecks) {
        await createCheckRun({
          token,
          owner: repo.owner,
          repo: repo.name,
          name: RUN_STATUS_CHECK_NAME,
          headSha: pr.headSha,
          skippedSummary:
            "Review skipped: this update only merges the PR base branch, with no conflicts or additional changes.",
        });
      }
      console.log(
        `Skipping base-only merge review for ${repo.owner}/${repo.name}#${issue.number} at ${pr.headSha}`,
      );
      return;
    } catch (err) {
      console.warn(`skipped check-run creation failed, dispatching review: ${String(err)}`);
    }
  }
  const role = (login: string) => collaboratorPermission({ token, owner: repo.owner, repo: repo.name, login });
  const [authorPermission, threadAuthorPermission] = await Promise.all([
    params.authorPermission ?? role(params.triggerer),
    issue.author === undefined || issue.author.toLowerCase() === params.triggerer.toLowerCase()
      ? undefined
      : !issue.author || issue.author.endsWith("[bot]") ? "none" as const : role(issue.author),
  ]);

  const version = await resolveActionVersion(ctx);
  const dispatchId = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const kind = params.kind === "docs_update" ? "docs" : params.kind === "task" ? "task" : "review";
  const title = `${repo.handle}: ${kind} ${pr ? "" : "issue "}#${issue.number} · ${dispatchId}`;

  const runId = await ctx.runMutation(internal.runs.recordDispatch, {
    owner: repo.owner,
    repo: repo.name,
    dispatchId,
    kind: params.kind,
    trigger: params.trigger,
    ...(pr ? { prNumber: issue.number, prTitle: issue.title, headSha: pr.headSha, ...pr.size } : {}),
    triggerer: params.triggerer,
    title,
  });
  if (!runId) return;

  let checkRunId: number | undefined;
  if (!params.docs && repo.statusChecks && pr?.headSha) {
    try {
      checkRunId = (
        await createCheckRun({
          token,
          owner: repo.owner,
          repo: repo.name,
          name: RUN_STATUS_CHECK_NAME,
          headSha: pr.headSha,
        })
      ).id;
    } catch (err) {
      console.warn(`check-run creation failed, continuing without: ${String(err)}`);
    }
  }

  try {
    if (checkRunId !== undefined) await ctx.runMutation(internal.runs.attachCheck, { id: runId, checkRunId });
    const event = buildRunEvent({
      trigger: params.trigger,
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
      ...(pr ? { branch: pr.headRef } : {}),
      authorPermission,
      ...(threadAuthorPermission ? { threadAuthorPermission } : {}),
      ...(params.beforeSha !== undefined ? { beforeSha: params.beforeSha } : {}),
      ...(params.commentId !== undefined ? { commentId: params.commentId } : {}),
    });
    const envelope = buildEnvelope({
      version,
      prompt: params.prompt,
      triggerer: params.triggerer,
      event,
      timeout: repo.timeout,
      ...(checkRunId !== undefined ? { checkRunId } : {}),
    });
    envelope.type = params.kind;
    if (pr && !params.docs) envelope.serverManagedReviews = true;
    if (params.docs) {
      Object.assign(event, { merge_sha: params.docs.mergeSha, docs_skill: params.docs.skill, title: "Documentation update", body: null });
    }

    await dispatchWorkflow({
      token,
      owner: repo.owner,
      repo: repo.name,
      workflow: actionWorkflow(),
      ref: repo.defaultBranch,
      inputs: { prompt: JSON.stringify(envelope), name: title },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await ctx.runMutation(internal.runs.markDispatchFailed, { id: runId, error: message });
    if (checkRunId !== undefined) {
      await finalizeCheckRun({
        token,
        owner: repo.owner,
        repo: repo.name,
        checkRunId,
        conclusion: "failure",
        summary: `workflow_dispatch failed: ${message}`,
      }).catch(() => undefined);
    }
    throw err;
  }
}

// ── run lifecycle from workflow_run events ───────────────────────────────────

export const reconcileCheck = internalAction({
  args: { id: v.id("runs"), attempt: v.number(), retry: v.optional(v.number()) },
  handler: async (ctx, { id, attempt, retry = 0 }): Promise<void> => {
    const run = await ctx.runQuery(internal.runs.pendingCheck, { id, attempt });
    if (!run) return;
    const { owner, repo, checkRunId, githubRunId } = run;
    try {
      const installation = await findRepoInstallation(owner, repo);
      if (!installation) return;
      const { token } = await createInstallationToken(installation.id, {
        repositories: [repo], permissions: { checks: "write", actions: "read" },
      });
      const check = await gh<{ name: string; head_sha: string; status: string } | null>(
        `/repos/${owner}/${repo}/check-runs/${checkRunId}`, { token, tolerate: [404] });
      if (!check || check.status === "completed" || check.name !== RUN_STATUS_CHECK_NAME ||
          check.head_sha !== run.headSha) return;

      let result = run.conclusion;
      if (githubRunId) {
        const current = await getWorkflowRun({ token, owner, repo, runId: githubRunId });
        if (current && current.run_attempt > attempt) return;
        if (current && (current.run_attempt !== attempt || current.status !== "completed")) {
          throw new Error("Workflow attempt still active");
        }
        if (current?.conclusion) result = current.conclusion;
      }
      if (!await ctx.runQuery(internal.runs.pendingCheck, { id, attempt })) return;
      const conclusion = result === "stale" || result === "timed_out" ? "timed_out"
        : result === "cancelled" || result === "success" ? result : "failure";
      await finalizeCheckRun({
        token, owner, repo, checkRunId, conclusion,
        summary: githubRunId
          ? `[Workflow run](https://github.com/${owner}/${repo}/actions/runs/${githubRunId}/attempts/${attempt}) ended with ${conclusion}.`
          : "No workflow completion was received for this dispatch.",
      });
    } catch (error) {
      if (retry >= 3) throw error;
      await ctx.scheduler.runAfter(10_000 * 6 ** retry, internal.dispatch.reconcileCheck, { id, attempt, retry: retry + 1 });
    }
  },
});

const DISPATCH_ID_RE = /· ([a-z0-9]{8})$/;

async function resolveWorkflowRun(
  owner: string,
  repo: string,
  runId: number,
): Promise<WorkflowRunInfo | null> {
  try {
    const installation = await findRepoInstallation(owner, repo);
    if (!installation) return null;
    const token = (await createInstallationToken(installation.id, { repositories: [repo] })).token;
    return await getWorkflowRun({ token, owner, repo, runId });
  } catch (err) {
    console.warn(`could not resolve run for ${owner}/${repo}#${runId}: ${String(err)}`);
    return null;
  }
}

/** one-off repair: re-observe every orphaned run with its API title so it folds into its dispatch. */
export const relinkOrphans = internalAction({
  args: { owner: v.string(), repo: v.string() },
  handler: async (ctx, args): Promise<{ relinked: number; unresolved: number }> => {
    const orphans = await ctx.runQuery(internal.runs.orphans, args);
    let relinked = 0;
    let unresolved = 0;
    for (const row of orphans) {
      const current = await resolveWorkflowRun(args.owner, args.repo, row.githubRunId!);
      const dispatchId = current ? DISPATCH_ID_RE.exec(current.display_title)?.[1] : undefined;
      if (!current || !dispatchId || !Number.isInteger(current.run_attempt)) {
        unresolved += 1;
        continue;
      }
      await handleWorkflowRun(
        ctx,
        {
          repository: { name: args.repo, owner: { login: args.owner } },
          action: current.status,
          workflow_run: { ...current, path: `.github/workflows/${actionWorkflow()}` },
        },
        true,
      );
      relinked += 1;
    }
    return { relinked, unresolved };
  },
});

async function handleWorkflowRun(
  ctx: ActionCtx,
  payload: Json,
  currentAttemptVerified = false,
): Promise<void> {
  const run = payload.workflow_run as Json;
  const path = String(run?.path ?? "");
  if (!path.endsWith(`/${actionWorkflow()}`)) return;

  const repository = payload.repository as Json;
  const owner = String(repository.owner?.login ?? "");
  const name = String(repository.name ?? "");
  let title = String(run.display_title ?? run.name ?? "");
  let dispatchId = DISPATCH_ID_RE.exec(title)?.[1];
  let current: WorkflowRunInfo | null = null;
  // the webhook's display_title is the workflow name for a workflow_dispatch
  // run; the API has the real run-name, which carries our dispatch id.
  if (!dispatchId && !currentAttemptVerified) {
    current = await resolveWorkflowRun(owner, name, Number(run.id));
    if (current) {
      title = current.display_title;
      dispatchId = DISPATCH_ID_RE.exec(title)?.[1];
    }
  }

  const action = String(payload.action);
  const conclusion = run.conclusion ? String(run.conclusion) : undefined;
  const status =
    action === "completed"
      ? conclusion === "success"
        ? "completed"
        : conclusion === "cancelled"
          ? "cancelled"
          : "failed"
      : action === "in_progress"
        ? "in_progress"
        : "queued";

  const observed = await ctx.runMutation(internal.runs.observeWorkflowRun, {
    owner,
    repo: name,
    ...(dispatchId ? { dispatchId } : {}),
    githubRunId: Number(run.id),
    githubRunAttempt: Number(run.run_attempt ?? 1),
    currentAttemptVerified,
    htmlUrl: String(run.html_url ?? ""),
    title,
    status,
    ...(conclusion ? { conclusion } : {}),
  });
  if (observed === null) {
    current ??= await resolveWorkflowRun(owner, name, Number(run.id));
    if (!current || !Number.isInteger(current.run_attempt)) {
      throw new Error(`Cannot establish the current GitHub attempt for ${owner}/${name}#${run.id}`);
    }
    await handleWorkflowRun(
      ctx,
      {
        repository,
        action: current.status,
        workflow_run: { ...current, path },
      },
      true,
    );
  }
}
