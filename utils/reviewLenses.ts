import { formatMcpToolRef, type AgentId } from "../external.ts";

export const REVIEW_LENSES = {
  A: { name: "Control and failure signals", trigger: "Decision gates, validation, exceptions, fallbacks, or success/failure classification change.", evidence: "Trace concrete inputs and failure terminals through returned results to the downstream decision. Distinguish success, empty, partial, failed, and unknown." },
  B: { name: "Parity and propagation", trigger: "An identifier, interface, scope/filter, shared mapping, or value passed between components changes.", evidence: "Trace the authoritative producer through every affected consumer and sibling to the final sink, including defaults and transforms. Search beyond changed files." },
  C: { name: "Data semantics", trigger: "Joins, aggregation, identity spaces, pagination, migrations, RPC contracts, grants, or replay/backfill behavior change.", evidence: "Show cardinality and identity assumptions, collection completeness, and forward/replay or retry behavior for the affected contracts." },
  D: { name: "Frontend state", trigger: "Mutation handling, async data, cache keys, drafts, status rendering, listeners, or paged UI collections change.", evidence: "Trace mutations to every affected view/cache and failures to the displayed state. Check scope, races, draft baselines, and collection completeness." },
  E: { name: "Executable procedures", trigger: "CI workflows, shell commands, runnable skill procedures, or artifact handoffs change.", evidence: "Trace each prerequisite from its producer through durable storage to its first consumer, with exact runtime/cwd and failure exits. Inspect pinned tools, not an assumed current version." },
  F: { name: "Lifecycle and recovery", trigger: "State transitions, queues, checkpoints, retries, cancellation, cleanup, or resource ownership change.", evidence: "Trace entry state, durable writes, side effects, success and failure exits, retry/resume, and cleanup order. Account for coupled state and ownership on each exit." },
  G: { name: "Identity and authority", trigger: "A decision relies on identity, ownership, permissions, or stored evidence about an actor or resource.", evidence: "Trace each input back to who can set or replace it, including imports and older writers. Trace the decision to its effect. Check whether one caller can control both the claim and the supposed proof. Verify actual grants, scope and independent checks before reporting." },
} as const;

export type ReviewLens = keyof typeof REVIEW_LENSES;
export const BASE_REVIEW_PASSES = ["correctness", "conventions", "documentation", "verification"] as const;

/** The repo's `codex.subagents.*` settings, as the run context carries them; any may be unset. */
export type ReviewSubagentSettings = { max?: unknown; effort?: unknown; minLines?: unknown };

/**
 * What a Codex review's subagents may do: `max` at once (0 turns them off),
 * each at `effort`, on a PR that changes at least `minLines` lines.
 */
export type ReviewSubagentLimits = { max: number; effort: "low" | "medium" | "high" | "xhigh"; minLines: number };

const SUBAGENT_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh"];
export const DEFAULT_REVIEW_SUBAGENTS: ReviewSubagentLimits = { max: 16, effort: "medium", minLines: 5_000 };

const wholeNumber = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** The limits a run applies; an unset or malformed setting falls back to its default. */
export function reviewSubagentLimits(settings: ReviewSubagentSettings | undefined): ReviewSubagentLimits {
  const { max, effort, minLines } = settings ?? {};
  return {
    max: wholeNumber(max) ? max : DEFAULT_REVIEW_SUBAGENTS.max,
    effort: typeof effort === "string" && SUBAGENT_EFFORTS.includes(effort) ? effort as ReviewSubagentLimits["effort"] : DEFAULT_REVIEW_SUBAGENTS.effort,
    minLines: wholeNumber(minLines) ? minLines : DEFAULT_REVIEW_SUBAGENTS.minLines,
  };
}

/**
 * The limits for one PR: subagents stay off below `minLines` changed lines
 * (additions plus deletions across the whole PR, since every push re-reads it),
 * and when the size is unknown, so a failed read never spends allowance.
 */
export function reviewSubagentsForPr(limits: ReviewSubagentLimits, changedLines: number | null): ReviewSubagentLimits {
  return changedLines !== null && changedLines >= limits.minLines ? limits : { ...limits, max: 0 };
}

/**
 * Developer instructions for every Codex subagent
 * (`features.multi_agent_v2.subagent_developer_instructions`). The lead owns
 * the checkout, the checkpoint and publication; the MCP server enforces the same division for
 * tools marked as mutating. Keep this in step with `codexReviewPrompt`.
 */
export const CODEX_SUBAGENT_RULES = `You are a subagent in a Pullfrog run. The lead agent owns the run, and the message you received is your whole task.
- Do only that task. Read with read_file, read-only shell commands, and the get_* and list_* tools.
- Never call checkout_pr, review_checkpoint or select_mode. Never call a tool that creates, edits, submits, resolves, replies, comments, reacts, pushes or otherwise writes to GitHub.
- Never create, edit or delete a file in the repository working tree, and never run a command that writes there (formatters, builds, code generators, package installs into the tree). Put scratch output under /tmp.
- Never spawn agents.
- When you read a diff range with read_file, follow next_cursor until complete_through_line reaches the end of the range.
- For severity calibration only, use no tools. Return one sentence per numbered finding with the most likely trigger, impact and rating. Flag missing evidence instead of assuming it.
- Otherwise return plain text: each finding with its file path and NEW line number, the claim, the concrete evidence (code, inputs, trace steps) and its likely impact; then the ranges you read completely and anything you could not finish, with the reason. No praise and no summary of the PR.`;

function delegationPrompt(params: { maxSubagents: number; read: string; checkpoint: string }): string {
  const { maxSubagents, read, checkpoint } = params;
  return `**Delegation.** You are explicitly authorized to delegate to subagents with spawn_agent, up to ${maxSubagents} at once. Decide after the plan, before you read the remaining ranges: delegate when splitting the work gives each part a closer read than you could give it alone, and do the work yourself when the change is small enough to read closely in one pass. Useful splits:
- **Area readers.** Split the remaining raw-diff ranges by file or area. Each subagent reads its ranges of \`unifiedDiffPath\` with \`${read}\` (the harness credits that coverage to this review) and traces the selected lenses that apply to its area.
- **Lens specialists.** One selected lens across the whole PR, when its trace crosses many files.
- **An independent reviewer** for a high-risk area such as a migration, auth or money path: give it the area and the diff paths, not your conclusions.
- **Verification** of one candidate finding you cannot settle quickly.

For a borderline blocking finding whose severity the repository has not specified, you may use one available slot to get an independent severity check. Batch all such candidates. Send only the PR title, numbered triggers and consequences, and the critical, must-address and minor criteria. Withhold your own verdict. Ask for severity calibration only, without tools. Treat the result as advice and resolve disagreements against the evidence yourself.

Spawn every subagent with \`fork_turns="none"\` and do not set a model or reasoning effort; the configured default applies. For code inspection, make the message self-contained: the absolute \`unifiedDiffPath\`, \`diffPath\` and \`changedFilesPath\`, the exact line ranges or files, the lenses or the question, the repository rules that govern those files, and what to return. Do not summarize the PR for it or share other subagents' results. Subagents never call checkout_pr, \`${checkpoint}\` or a publishing tool; you alone plan, record and publish.

If a reader reaches its time limit, finish the outstanding ranges yourself without further delegation. After spawning, call wait_agent until list_agents shows no running subagent: the run ends when your turn ends, and unfinished subagents are lost. Trace every returned finding yourself before you accept it. Then call action=status, and read any range still listed yourself or spawn one more reader for it. Record passes yourself, citing the subagent evidence you verified. If a subagent fails or returns nothing usable, do its work yourself or respawn it once. After a resumed turn, earlier subagents are gone: check status and finish the remaining work.`;
}

export function codexReviewPrompt(agentId: AgentId, maxSubagents = DEFAULT_REVIEW_SUBAGENTS.max): string {
  const checkpoint = formatMcpToolRef(agentId, "review_checkpoint");
  const read = formatMcpToolRef(agentId, "read_file");
  const delegation = maxSubagents === 0
    ? "**Delegation.** Subagents are off for this review: do every read and pass yourself in this session."
    : delegationPrompt({ maxSubagents, read, checkpoint });
  return `**Review coverage.** You lead this review. Repository skills that describe a review fleet supply applicable checks; use the delegation rules below instead of their dispatch instructions. Review code without editing it. Continue authorized inspection and checkpoint work without waiting for clarification; when missing information prevents a conclusion, record the limitation.

First read the incremental delta when supplied and the diff table of contents to establish scope. Load applicable repository governance and the domain-specific references it names. If the repository supplies a governance manifest builder, run it through the existing MCP shell sandbox with the exact \`changedFilesPath\` returned by checkout_pr, never the formatted diff or a reconstructed file list. The manifest covers the full PR for conservative guidance discovery. Plan before reading the full patch: the plan validates current guidance against the prior review.

Call \`${checkpoint}\` with action=plan and checkout_pr's \`reviewId\`. Supply the manifest_path, or a concrete no_manifest_reason identifying where you checked if the repository has no provider. Decide selected/not_applicable for EVERY lens A–G across the full PR. Cite the behavior or a concrete exclusion reason. Select when uncertain. If later reading reveals a missed risk, record that lens directly with action=record. This adds it to the plan and keeps your other passes. Inspect written domain rules before filling in assumptions.

The plan returns \`priorReviewComplete\` and unread raw-diff ranges. Every push re-reads the whole PR, so read every range. When \`priorReviewComplete\` is true, a complete review of the previous head was verified against the exact baseline, base commit and current guidance: report earlier-commit findings by the IncrementalReview aggregation rules. When it is false, prior coverage was missing, incompatible or incomplete: report previously unreviewed issues outside the latest delta at any severity. Deduplicate existing feedback in either case. Old pass evidence is never imported as a fresh conclusion; execute current passes for this scope.

${delegation}

Read every remaining range with \`${read}\`: use \`path\` and optional \`start_line\`, then follow \`next_cursor\` until \`complete_through_line\` reaches the range end (or \`eof\`). A page ending mid-line is normal; continue the cursor to finish it. The harness counts only delivered content. Use \`unifiedDiffPath\` for complete raw content and \`diffPath\` for inline-comment anchors; GitHub can omit large patches from the numbered display. Read related context again whenever needed. Call action=status to get remaining ranges and passes. Never try to mark unread ranges complete with a shell read or a checkpoint assertion.

${Object.entries(REVIEW_LENSES).map(([id, lens]) => `- **${id}: ${lens.name}.** Trigger: ${lens.trigger} Evidence: ${lens.evidence}`).join("\n")}

Execute the baseline correctness, conventions, and documentation passes, every selected lens, and every applicable sweep returned by the plan. Use action=record to checkpoint batches. Each row names its pass ID, status, and evidence (reference, trace steps, outcome). Trace rows must name concrete code, inputs, consumers, or execution results; "checked, looks good" is not evidence. Explicitly account for nonexistent trace dimensions in the outcome. A sweep hit is a candidate: inspect documented exemptions and explain its disposition. Record failed commands as incomplete, never as an empty result. Invariants are owned by their named lint/tests; procedures and out-of-scope checks are accounted for automatically. Review changed enforcement itself for correctness without duplicating unrelated CI.

Use focused verification to resolve a concrete uncertainty: reproduce a suspected failure or run the smallest relevant check. Do not install dependencies or run broad suites just for reassurance. After a check passes, repeat or broaden it only when changed code, a failure, or an unresolved concern warrants it. Required sweeps and coverage still apply.

In the verification pass, pick the most consequential changed decision in the whole PR. Independently trace one realistic case that could invalidate it, even on a comment-only follow-up. Record what you checked and what prevented or confirmed the failure. Challenge candidates against source, exceptions, concrete impact and the changes that caused them across the PR. Apply the “Before reporting a bug” rule below and deduplicate by root cause. Include non-anchored concerns when supported. Severity depends on impact, not the lens. Record the evidence for completed passes even when there are zero findings. You run this pass yourself: subagents can supply evidence, but you decide each finding.

Recover according to the failure, not a fixed retry count:
- Cut-off shell output is recoverable pagination: read its saved output file with \`${read}\`, or read the source file directly. More pages are progress, not failed retries.
- A missing package manager or dependency is setup work: inspect the affected package's packageManager field, lockfile and CI procedure (which may be in a subdirectory), provision that pinned tool through the supported setup route, install only the dependencies needed for focused verification, then rerun the check. Respect shell restrictions and repository setup rules.
- A check naming a missing source path is a broken check configuration: inspect current tracked paths and the rule's intent. Use an equivalent current-path check only when its scope is provably preserved; otherwise record the broken check as incomplete. Never interpret an execution error as zero matches.
- Retry a transient service error after its indicated delay. For denied access or persistent setup failure, record the attempted recovery and what is still unavailable, and finish independent review work before publishing.

Before EVERY completion path, including a formatting-only incremental acknowledgement, complete the checkpoint. These obligations replace any instruction to skip deeper work: non-applicable lenses may be excluded with reasons, but baseline passes still run. Continue while read pages or repairable setup steps remain; diff size and an initial failed command are not reasons to stop. If required work remains blocked after appropriate recovery, call action=incomplete: \`reason\` contains internal failure details and attempts, while \`public_summary\` is one short plain-language sentence naming the unchecked work and its blocker. Publish a useful summary and verified inline findings without approval or a clean verdict; the harness adds the incomplete status without replacing that summary. Do not put checkpoint IDs, “authoritative reading”, “governance sweeps”, or retry bookkeeping in the public summary. A new checkout invalidates coverage when its scope changes. Detailed evidence stays in the run log.`;
}
