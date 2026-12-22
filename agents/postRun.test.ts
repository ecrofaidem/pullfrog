import { describe, expect, it, vi } from "vitest";
import type { ToolState } from "../toolState.ts";
import type { AgentRunContext } from "./shared.ts";
import { awaitAgentResult, buildReflectionPrompt, getUnsubmittedReview, runPostRunRetryLoop } from "./postRun.ts";

function makeToolState(overrides: Partial<ToolState> = {}): ToolState {
  return {
    repos: new Map([["o/r", { owner: "o", name: "r", dir: "/tmp/r", access: "primary" }]]),
    primaryRepoKey: "o/r",
    progressComment: undefined,
    hadProgressComment: true,
    prepushFailureCount: 0,
    noopReviewSubmissions: 0,
    emptyCommentRefusals: 0,
    backgroundProcesses: new Map(),
    usageEntries: [],
    ...overrides,
  };
}

describe("getUnsubmittedReview", () => {
  it("returns null when mode is not a review mode", () => {
    expect(getUnsubmittedReview(makeToolState({ selectedMode: "Build" }))).toBeNull();
    expect(getUnsubmittedReview(makeToolState())).toBeNull();
  });

  it("returns null when a review was already submitted", () => {
    expect(
      getUnsubmittedReview(
        makeToolState({
          selectedMode: "Review",
          review: { id: 1, nodeId: "n", reviewedSha: undefined },
        })
      )
    ).toBeNull();
  });

  it("fires for Review even when report_progress wrote a final summary", () => {
    // Review's only valid exit is `create_pull_request_review`. a summary
    // comment is not a substitute, and accepting it here previously let
    // subagent-flipped `finalSummaryWritten` silence the gate.
    expect(
      getUnsubmittedReview(makeToolState({ selectedMode: "Review", finalSummaryWritten: true }))
    ).toBe("Review");
  });

  it("returns null for IncrementalReview when report_progress wrote a final summary", () => {
    // IncrementalReview treats `report_progress` as a legitimate
    // "no review warranted" exit, matching the post-failure error message.
    expect(
      getUnsubmittedReview(
        makeToolState({ selectedMode: "IncrementalReview", finalSummaryWritten: true })
      )
    ).toBeNull();
  });

  it("returns null when there is no progress comment to anchor the failure to", () => {
    expect(
      getUnsubmittedReview(makeToolState({ selectedMode: "Review", hadProgressComment: false }))
    ).toBeNull();
  });

  it("returns the selected mode when the gate should fire", () => {
    expect(getUnsubmittedReview(makeToolState({ selectedMode: "Review" }))).toBe("Review");
    expect(getUnsubmittedReview(makeToolState({ selectedMode: "IncrementalReview" }))).toBe(
      "IncrementalReview"
    );
  });
});

describe("buildReflectionPrompt", () => {
  it("uses the supplied editing path for repository and cross-repository learnings", () => {
    const prompt = buildReflectionPrompt(makeToolState({ selectedMode: "Review", learningsFilePath: "/tmp/learnings.md", xrepoLearningsFilePath: "/tmp/xrepo.md" }), "Edit files through the MCP shell.");
    expect(prompt).toContain("Edit files through the MCP shell.");
    expect(prompt).not.toContain("native file tools");
    expect(prompt).toContain("/tmp/xrepo.md");
  });
  it("keeps the reflection turn with the lead, after a review that delegated", () => {
    const prompt = buildReflectionPrompt(makeToolState({ selectedMode: "Review", learningsFilePath: "/tmp/learnings.md" }));
    expect(prompt?.startsWith("Do this turn's work yourself: do not spawn, message or wait for subagents.")).toBe(true);
    expect(buildReflectionPrompt(makeToolState({ selectedMode: "Review" }))).toBeUndefined();
  });
});

function reviewRun() {
  const toolState = makeToolState({ selectedMode: "Review" });
  const ctx = { toolState, payload: { event: { issue_number: 1 } } } as AgentRunContext;
  return { ctx, initialResult: { success: true }, initialUsage: undefined, resume: vi.fn().mockResolvedValue({ success: true }) };
}

const review = { id: 9, nodeId: "review", reviewedSha: "abc" };

it("waits for the submitted review after an agent failure", async () => {
  const run = reviewRun();
  run.ctx.toolState.writesInFlight = new Set([Promise.resolve().then(() => {
    run.ctx.toolState.review = review;
    run.ctx.toolState.writesInFlight?.clear();
  })]);
  const result = await runPostRunRetryLoop({ ...run, initialResult: { success: false, error: "lost connection" } });
  expect(result.success).toBe(true);
  expect(run.resume).not.toHaveBeenCalled();
});

it("keeps a failed agent result for absent coverage or absent structured output", async () => {
  for (const outputRequired of [false, true]) {
    const run = reviewRun();
    run.ctx.outputRequired = outputRequired;
    if (!outputRequired) run.ctx.toolState.agent = "codex";
    run.ctx.toolState.review = review;
    const result = await runPostRunRetryLoop({ ...run, initialResult: { success: false, error: "original" } });
    expect(result).toMatchObject({ success: false, error: "original" });
  }
});

it("reports the repeated submission refusal without spending all resume attempts", async () => {
  const run = reviewRun();
  const error = "unresolved review thread";
  run.ctx.toolState.reviewRefusal = { error };
  run.resume.mockImplementation(async () => {
    run.ctx.toolState.reviewRefusal = { error };
    return { success: true };
  });
  const result = await runPostRunRetryLoop(run);
  expect(result.success).toBe(false);
  expect(result.error).toContain(error);
  expect(run.resume).toHaveBeenCalledTimes(1);
});

it("asks for missing structured output before reflection and preserves it", async () => {
  const run = reviewRun();
  run.ctx.outputRequired = true;
  run.ctx.toolState.review = review;
  run.resume.mockImplementation(async ({ prompt }) => {
    run.ctx.toolState.output = prompt.includes("set_output") ? "done" : "reflection";
    return { success: true };
  });
  const result = await runPostRunRetryLoop({ ...run, reflectionPrompt: "reflect" });
  expect(result.success).toBe(true);
  expect(run.resume).toHaveBeenCalledTimes(2);
  expect(run.ctx.toolState.output).toBe("done");
});

it("only rescues a deadline after delivery and never masks a different rejection", async () => {
  const { ctx } = reviewRun();
  const idle = new Promise<never>(() => {});
  const deadline = { at: Date.now(), message: "agent run timed out" };
  await expect(awaitAgentResult(ctx, idle, idle, deadline)).rejects.toThrow(deadline.message);
  ctx.toolState.review = review;
  await expect(awaitAgentResult(ctx, idle, idle, deadline)).resolves.toMatchObject({ success: true });
  await expect(awaitAgentResult(ctx, idle, Promise.reject(new Error("activity")), deadline)).rejects.toThrow("activity");
  await expect(awaitAgentResult(ctx, Promise.reject(new Error(deadline.message)), idle, deadline)).rejects.toThrow(deadline.message);
  ctx.outputRequired = true;
  await expect(awaitAgentResult(ctx, idle, idle, deadline)).rejects.toThrow(deadline.message);
  ctx.toolState.output = "done";
  ctx.toolState.agent = "codex";
  await expect(awaitAgentResult(ctx, idle, idle, deadline)).rejects.toThrow(deadline.message);
});
