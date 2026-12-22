import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const permissionTier = v.union(
  v.literal("disabled"),
  v.literal("restricted"),
  v.literal("enabled")
);

/** ceiling for native Codex runs; the action lands it on a tier the signed-in plan has */
export const codexSpeed = v.union(v.literal("standard"), v.literal("fast"), v.literal("ultrafast"));
export const codexSubagentEffort = v.union(v.literal("low"), v.literal("medium"), v.literal("high"), v.literal("xhigh"));

export const reviewAuthorsMode = v.union(v.literal("all"), v.literal("allowlist"));

export const runStatus = v.union(
  v.literal("dispatched"),
  v.literal("queued"),
  v.literal("in_progress"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("cancelled")
);

const codexWeeklyUsage = v.object({
  plan: v.optional(v.string()), usedPercent: v.number(), windowSeconds: v.number(), resetAt: v.number(),
});
export const codexQuotaResult = v.union(
  v.object({ status: v.union(v.literal("available"), v.literal("exhausted")), weekly: codexWeeklyUsage }),
  v.object({ status: v.literal("authentication") }),
  v.object({ status: v.literal("provider_denied"), weekly: v.optional(codexWeeklyUsage) }),
  v.object({ status: v.literal("unknown"), reason: v.union(
    v.literal("malformed"), v.literal("http"), v.literal("timeout"), v.literal("network"), v.literal("aborted"),
  ) }),
);

export const codexDenialReason = v.union(v.literal("busy"), v.literal("exhausted"), v.literal("authentication"), v.literal("configuration"), v.literal("unknown"));

export default defineSchema({
  /** one row per GitHub account the App is installed on. */
  installations: defineTable({
    owner: v.string(),
    installationId: v.number(),
    isOrg: v.boolean(),
    repositorySelection: v.string(),
    suspended: v.boolean(),
    updatedAt: v.number(),
  }).index("by_owner", ["owner"]),

  /**
   * per-repo settings. the first block mirrors the fields of the action's
   * RepoSettings that we let people edit (see action/utils/runContext.ts); the
   * second block is dispatcher policy the action never sees.
   */
  repos: defineTable({
    owner: v.string(),
    name: v.string(),
    enabled: v.boolean(),
    defaultBranch: v.string(),

    model: v.union(v.string(), v.null()),
    /** reasoning-effort position on [0,1]; the action lands it on the model's ladder */
    effort: v.union(v.number(), v.null()),
    setupScript: v.union(v.string(), v.null()),
    postCheckoutScript: v.union(v.string(), v.null()),
    push: permissionTier,
    shell: permissionTier,
    codexAgent: v.boolean(),
    /** unset until first saved; the action then falls back to its legacy env flag */
    codexSpeed: v.optional(codexSpeed),
    /** most review subagents at once; 0 turns them off. unset uses the action's default */
    codexSubagentMax: v.optional(v.number()),
    /** review subagents' reasoning effort. unset uses the action's default */
    codexSubagentEffort: v.optional(codexSubagentEffort),
    /** PR size (changed lines) below which reviews run without subagents. unset uses the action's default */
    codexSubagentMinLines: v.optional(v.number()),
    /** weekly-limit percentage below which Ultrafast runs at Fast; 0 turns it off. unset uses the action's default */
    codexSpeedFallbackBelow: v.optional(v.number()),
    statusChecks: v.boolean(),
    progressComments: v.boolean(),

    /** comment handle without the @, e.g. `frogbot` */
    handle: v.string(),
    /** appended to every review body, e.g. 🐸 */
    signature: v.string(),
    reviewAuthorsMode,
    reviewAuthors: v.array(v.string()),
    reviewOnSynchronize: v.boolean(),
    docsUpdateEnabled: v.optional(v.boolean()),
    docsUpdateSkill: v.optional(v.string()),
    /** action `timeout` input, e.g. `1h` */
    timeout: v.string(),
    updatedAt: v.number(),
    updatedBy: v.optional(v.string()),
  }).index("by_owner_name", ["owner", "name"]),

  /** encrypted secret values. `repo: null` is account scope (shared across the owner's repos). */
  secrets: defineTable({
    owner: v.string(),
    repo: v.union(v.string(), v.null()),
    name: v.string(),
    ciphertext: v.string(),
    iv: v.string(),
    updatedAt: v.number(),
    updatedBy: v.optional(v.string()),
    /** Codex chain bookkeeping; absent on plain API keys */
    lastRefreshAt: v.optional(v.number()),
    refreshRejectedAt: v.optional(v.number()),
    refreshRejectedReason: v.optional(v.string()),
    /** refresh lease: the holder rotates the chain, everyone else waits and re-reads */
    leaseUntil: v.optional(v.number()),
  }).index("by_scope_name", ["owner", "repo", "name"]),

  /** Canonical subscription identity; pooled credentials never enter legacy visibleTo. */
  codexAccounts: defineTable({
    owner: v.string(),
    repo: v.union(v.string(), v.null()),
    label: v.string(),
    providerAccountId: v.string(),
    generation: v.number(),
    credentialVersion: v.number(),
    ciphertext: v.string(),
    iv: v.string(),
    enabled: v.boolean(),
    authState: v.union(v.literal("ready"), v.literal("rejected"), v.literal("uncertain")),
    /** Occupancy survives reenrollment until the owning execution has stopped. */
    activeAssignmentId: v.optional(v.string()),
    activeOwnershipToken: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_owner_provider", ["owner", "providerAccountId"])
    .index("by_scope", ["owner", "repo"]),

  /** Durable attempt ownership; v2 hands out access tokens and locks only preflight. */
  codexAssignments: defineTable({
    owner: v.string(), repo: v.string(), runId: v.string(), runAttempt: v.string(),
    runtimeInstance: v.string(), accountId: v.id("codexAccounts"),
    generation: v.number(), credentialVersion: v.number(), ownershipToken: v.string(),
    accountAlias: v.string(),
    accessOnly: v.optional(v.boolean()),
    phase: v.union(v.literal("reserved"), v.literal("refreshing"), v.literal("active"), v.literal("released"), v.literal("quarantined")),
    denialReason: v.optional(codexDenialReason), retryAt: v.optional(v.number()),
    /** Permanent receipt distinguishes completion from a retryable preflight skip. */
    finalizationStatus: v.optional(v.union(v.literal("released"), v.literal("quarantined"), v.literal("stale"))),
    createdAt: v.number(), updatedAt: v.number(),
  }).index("by_attempt", ["owner", "repo", "runId", "runAttempt"])
    .index("by_finalization", ["finalizationStatus"]),

  /** Weekly-limit history per pooled account, for burn rates and projections. Pruned after 35 days. */
  codexQuotaSamples: defineTable({
    accountId: v.id("codexAccounts"),
    observedAt: v.number(),
    usedPercent: v.number(),
    /** Unix seconds */
    resetAt: v.number(),
    plan: v.optional(v.string()),
    status: v.union(v.literal("available"), v.literal("exhausted"), v.literal("provider_denied")),
  }).index("by_account_time", ["accountId", "observedAt"])
    .index("by_time", ["observedAt"]),

  /** Latest observation only; generation and credential version are part of its validity. */
  codexQuotaObservations: defineTable({
    accountId: v.id("codexAccounts"),
    generation: v.number(),
    credentialVersion: v.number(),
    observedAt: v.number(),
    result: codexQuotaResult,
  }).index("by_account", ["accountId"]),

  /** Explicit ordered membership. Creating a configuration does not activate it. */
  codexPools: defineTable({
    owner: v.string(),
    repo: v.string(),
    accountIds: v.array(v.id("codexAccounts")),
    enabled: v.boolean(),
    updatedAt: v.number(),
  }).index("by_repo", ["owner", "repo"]),

  /** one row per dispatched or observed action run. */
  runs: defineTable({
    owner: v.string(),
    repo: v.string(),
    /** short id we bake into the run-name so workflow_run webhooks can find us */
    dispatchId: v.optional(v.string()),
    githubRunId: v.optional(v.number()),
    githubRunAttempt: v.optional(v.number()),
    htmlUrl: v.optional(v.string()),
    kind: v.string(),
    trigger: v.string(),
    prNumber: v.optional(v.number()),
    prTitle: v.optional(v.string()),
    headSha: v.optional(v.string()),
    reviewedCommitSha: v.optional(v.string()),
    reviewedLines: v.optional(v.number()),
    triggerer: v.optional(v.string()),
    title: v.string(),
    status: runStatus,
    conclusion: v.optional(v.string()),
    checkRunId: v.optional(v.number()),
    finalizedCheckRunId: v.optional(v.number()),
    docsOutcome: v.optional(v.union(v.literal("no_change"), v.literal("published"), v.literal("blocked"), v.literal("failed"))),
    docsPullRequestUrl: v.optional(v.string()),
    /** whole-PR size from the pull_request webhook at dispatch; absent for comment triggers */
    additions: v.optional(v.number()),
    deletions: v.optional(v.number()),
    changedFiles: v.optional(v.number()),
    /** pooled account that served the run and its weekly % when the run took it */
    codexAccountId: v.optional(v.id("codexAccounts")),
    /** GitHub run attempt the account attribution belongs to */
    codexAttempt: v.optional(v.string()),
    quotaStartPercent: v.optional(v.number()),
    /** reported by the action at the end of the run */
    quotaEndPercent: v.optional(v.number()),
    codexSpeed: v.optional(v.string()),
    codexSubagents: v.optional(v.number()),
    /** fields the action PATCHes back (see action/utils/patchWorkflowRunFields.ts) */
    model: v.optional(v.string()),
    modelSource: v.optional(v.union(v.literal("env"), v.literal("input"))),
    effortSource: v.optional(v.literal("input")),
    agent: v.optional(v.string()),
    credential: v.optional(v.string()),
    inputTokens: v.optional(v.number()),
    outputTokens: v.optional(v.number()),
    cacheReadTokens: v.optional(v.number()),
    cacheWriteTokens: v.optional(v.number()),
    costUsd: v.optional(v.number()),
    prNodeId: v.optional(v.string()),
    issueNodeId: v.optional(v.string()),
    reviewNodeId: v.optional(v.string()),
    planCommentNodeId: v.optional(v.string()),
    summarySnapshot: v.optional(v.string()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_repo", ["owner", "repo", "createdAt"])
    .index("by_repo_pr", ["owner", "repo", "prNumber"])
    .index("by_repo_status", ["owner", "repo", "status", "createdAt"])
    .index("by_github_run", ["githubRunId"])
    .index("by_dispatch", ["dispatchId"]),

  /** A slim mirror of each run for the Usage page, which must not read whole run documents. Kept in step by runs.ts. */
  runUsage: defineTable({
    runId: v.id("runs"),
    owner: v.string(),
    repo: v.string(),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
    status: runStatus,
    kind: v.string(),
    prNumber: v.optional(v.number()),
    prTitle: v.optional(v.string()),
    htmlUrl: v.optional(v.string()),
    tokens: v.number(),
    lines: v.optional(v.number()),
    codexAccountId: v.optional(v.id("codexAccounts")),
    quotaStartPercent: v.optional(v.number()),
    quotaEndPercent: v.optional(v.number()),
    codexSpeed: v.optional(v.string()),
    codexSubagents: v.optional(v.number()),
  })
    .index("by_run", ["runId"])
    .index("by_repo", ["owner", "repo", "createdAt"])
    .index("by_account", ["codexAccountId", "createdAt"]),

  /** the ChatGPT subscription's remaining limit, read from OpenAI every 15 minutes per stored chain. */
  codexUsage: defineTable({
    secretId: v.id("secrets"),
    plan: v.optional(v.string()),
    usedPercent: v.number(),
    windowSeconds: v.number(),
    resetAt: v.number(),
    fetchedAt: v.number(),
  }).index("by_secret", ["secretId"]),

  /** Deduplication for manual or automated webhook redeliveries. Expires after seven days. */
  webhookDeliveries: defineTable({
    deliveryId: v.string(),
    receivedAt: v.number(),
  }).index("by_delivery", ["deliveryId"]),

  /** cached package.json version of the action repo, so the envelope's `version` tracks merges. */
  actionVersion: defineTable({
    repo: v.string(),
    version: v.string(),
    fetchedAt: v.number(),
  }).index("by_repo", ["repo"]),
});
