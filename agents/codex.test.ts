import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { codex } from "./codex.ts";
import { log } from "../utils/cli.ts";
import { initToolState } from "../toolState.ts";
import { currentCodexUsage } from "../utils/codexUsage.ts";
import { renderRunStats } from "../utils/runStats.ts";
import type { AgentRunContext } from "./shared.ts";

const mocks = vi.hoisted(() => ({ install: vi.fn(), spawn: vi.fn(), codexHome: vi.fn(), usage: vi.fn(), reflection: vi.fn(), resumed: undefined as unknown }));
// the weekly limit the run's login reports; most tests run with plenty left
vi.mock("../utils/codexUsage.ts", async (original) => ({ ...await original<typeof import("../utils/codexUsage.ts")>(), primeCodexUsage: mocks.usage }));
vi.mock("../utils/install.ts", () => ({ installFromNpmTarball: mocks.install }));
vi.mock("../utils/codexHome.ts", () => ({ installCodexHome: mocks.codexHome }));
vi.mock("../utils/codexPool.ts", () => ({ registerCodexPoolAuth: () => false, markCodexPoolChild: () => {} }));
vi.mock("../utils/skills.ts", () => ({ installBundledSkills: () => {} }));
vi.mock("../utils/subprocess.ts", async (original) => ({ ...await original<typeof import("../utils/subprocess.ts")>(), spawn: mocks.spawn }));
vi.mock("./postRun.ts", () => ({
  buildReflectionPrompt: mocks.reflection,
  runPostRunRetryLoop: async ({ initialResult, resume }: { initialResult: unknown; resume: (args: unknown) => Promise<unknown> }) => {
    mocks.resumed = await resume({ previousResult: { threadId: "fixture-thread" }, prompt: "Finish the local commit" });
    return initialResult;
  },
}));

const dirs: string[] = [];
beforeEach(() => { mocks.install.mockResolvedValue("/fixture/codex"); mocks.usage.mockResolvedValue({ plan: "pro", usedPercent: 50, windowSeconds: 604_800, resetAt: 0 }); });
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it.each([
  ["pull_request_merged", "disabled", "workspace-write"],
  ["pull_request", "disabled", "read-only"],
  ["pull_request", "enabled", "workspace-write"],
  ["pull_request", "disabled", "read-only", "openai/gpt-6.2-sol"],
  ["pull_request", "disabled", "read-only", "openai/gpt-6.3-astra"],
])("configures %s with push=%s as %s for initial and resumed turns (model %s)", async (trigger, push, sandbox, model?: string) => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const dir = mkdtempSync(join(tmpdir(), "codex-config-test-")); dirs.push(dir);
  mocks.spawn.mockResolvedValue({ exitCode: 0 });
  const ctx = {
    payload: { event: { trigger }, push, shell: "restricted", effort: model?.endsWith("astra") ? 1 : 0.5 },
    mcpToken: "fixture-local-token", tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Update documentation" },
    toolState: {}, apiToken: "", subagentDeniedTools: [], resolvedModel: model,
  } as unknown as AgentRunContext;
  await codex.run(ctx);
  const config = readFileSync(join(dir, ".codex", "config.toml"), "utf8");
  expect(config).toContain(`sandbox_mode = "${sandbox}"`);
  expect(config).toContain('approval_policy = "never"');
  expect(config).toContain('bearer_token_env_var = "PULLFROG_MCP_TOKEN"');
  expect(config).not.toContain(ctx.mcpToken);
  const effort = model?.endsWith("astra") ? "max" : "high";
  if (model) {
    expect(config).toContain(`model = "${model.split("/")[1]}"`);
    expect(config).toContain(`model_reasoning_effort = "${effort}"`);
  }
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  for (const [{ args, env }] of mocks.spawn.mock.calls) {
    expect(env.PULLFROG_MCP_TOKEN).toBe(ctx.mcpToken);
    expect(args.join(" ")).not.toContain(ctx.mcpToken);
    expect(args).toContain(`sandbox_mode="${sandbox}"`);
    expect(args).toContain("features.shell_tool=false");
    if (model) {
      expect(args).toContain(`model="${model.split("/")[1]}"`);
      expect(args).toContain(`model_reasoning_effort="${effort}"`);
    }
  }
  expect(ctx.payload.push).toBe(push);
  expect(mocks.reflection).toHaveBeenCalledWith(ctx.toolState, expect.stringContaining("MCP tool"));
  expect(mocks.reflection.mock.calls[0]![1].includes("Do not modify the checkout")).toBe(sandbox === "read-only");
});

const catalog = (tiers: string[]) => JSON.stringify({ models: [{ slug: "gpt-6.1-sol", additional_speed_tiers: tiers }] });

it.each([
  // setting, legacy env flag, catalog tiers (null = unreadable), applied tier
  [undefined, undefined, ["fast", "ultrafast"], undefined],
  [undefined, "1", ["fast"], "fast"],
  ["standard", "1", ["fast"], undefined],
  ["fast", undefined, ["fast", "ultrafast"], "fast"],
  ["fast", undefined, [], undefined],
  ["ultrafast", undefined, ["fast", "ultrafast"], "ultrafast"],
  ["ultrafast", undefined, ["fast"], "fast"],
  ["ultrafast", undefined, [], undefined],
  ["ultrafast", undefined, null, "fast"],
])("speed setting %s with env %s and catalog %j applies %s", async (setting, flag, tiers, applied) => {
  vi.stubEnv("PULLFROG_CODEX_FAST_MODE", flag);
  const dir = mkdtempSync(join(tmpdir(), "codex-speed-test-")); dirs.push(dir);
  const codexHome = join(dir, ".codex");
  mocks.codexHome.mockReturnValue({ codexHome, authPath: join(codexHome, "auth.json"), originalRefresh: "fixture" });
  mocks.spawn.mockImplementation(async ({ args }: { args: string[] }) =>
    args[0] === "debug" ? { exitCode: tiers ? 0 : 1, stdout: tiers ? catalog(tiers) : "" } : { exitCode: 0 });
  const ctx = {
    payload: { event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted", effort: 0.5 },
    resolvedModel: "openai/gpt-6.1-sol", codexSpeed: setting,
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState: {}, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext;

  await codex.run(ctx);

  const features = applied === "ultrafast" ? ["fast_mode", "ultrafast_mode"] : applied ? ["fast_mode"] : [];
  const config = readFileSync(join(codexHome, "config.toml"), "utf8");
  expect(config.match(/^service_tier = .*$/m)?.[0]).toBe(applied && `service_tier = "${applied}"`);
  for (const name of ["fast_mode", "ultrafast_mode"]) expect(config.includes(`${name} = true`)).toBe(features.includes(name));
  expect(config).toContain('model = "gpt-6.1-sol"');
  expect(config).toContain('model_reasoning_effort = "high"');
  const calls = mocks.spawn.mock.calls.map(([options]) => options);
  const catalogReads = calls.filter(({ args }) => args[0] === "debug");
  const turns = calls.filter(({ args }) => args[0] !== "debug");
  expect(catalogReads).toHaveLength(setting === "standard" || (!setting && !flag) ? 0 : 1);
  for (const { args, env } of catalogReads) {
    expect(env.CODEX_HOME).toBe(codexHome);
    expect(args).toContain("features.daemon_auto_start=false");
  }
  expect(turns).toHaveLength(2);
  for (const { args, env } of turns) {
    expect(env.CODEX_HOME).toBe(codexHome);
    expect(args.find((arg: string) => arg.startsWith("service_tier="))).toBe(applied && `service_tier="${applied}"`);
    for (const name of ["fast_mode", "ultrafast_mode"]) expect(args.includes(`features.${name}=true`)).toBe(features.includes(name));
    expect(args).toContain('sandbox_mode="read-only"');
    expect(args).toContain("features.shell_tool=false");
  }
  expect(turns[1]!.args).toContain("resume");
});

it("passes the requested tier through on an API-key run, which has no plan catalog to read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-speed-test-")); dirs.push(dir);
  mocks.spawn.mockResolvedValue({ exitCode: 0 });
  await codex.run({
    payload: { event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted" },
    resolvedModel: "openai/gpt-6.1-sol", codexSpeed: "ultrafast",
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState: {}, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  for (const [{ args }] of mocks.spawn.mock.calls) expect(args).toContain('service_tier="ultrafast"');
});

// A run's classification, not its PR association or prompt text, decides speed.
it.each([
  ["review", "issue_comment_created", "ultrafast"],
  ["incremental_review", "pull_request_synchronize", "ultrafast"],
  ["docs_update", "pull_request_merged", undefined],
  ["task", "issue_comment_created", undefined],
  ["task", "pull_request_opened", undefined],
  ["future_task", "pull_request_opened", undefined],
  [undefined, "issue_comment_created", undefined],
  [undefined, "workflow_dispatch", undefined],
  [undefined, "unknown", undefined],
])("run type %s and trigger %s apply %s on initial and resumed turns", async (type, trigger, applied) => {
  vi.stubEnv("PULLFROG_CODEX_FAST_MODE", "1");
  const dir = mkdtempSync(join(tmpdir(), "codex-run-speed-test-")); dirs.push(dir);
  const codexHome = join(dir, ".codex");
  mocks.codexHome.mockReturnValue({ codexHome, authPath: join(codexHome, "auth.json"), originalRefresh: "fixture" });
  mocks.spawn.mockImplementation(async ({ args }: { args: string[] }) =>
    args[0] === "debug" ? { exitCode: 0, stdout: catalog(["fast", "ultrafast"]) } : { exitCode: 0 });
  const toolState = {} as AgentRunContext["toolState"];
  await codex.run({
    payload: { type, event: { trigger, is_pr: true }, push: "disabled", shell: "restricted", effort: 0.5 },
    resolvedModel: "openai/gpt-6.1-sol", codexSpeed: "ultrafast",
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review or update the docs" },
    toolState, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  // the applied tier is what the end-of-run PATCH reports
  expect(toolState.codexSpeed).toBe(applied ?? "standard");
  const config = readFileSync(join(codexHome, "config.toml"), "utf8");
  expect(config.match(/^service_tier = .*$/m)?.[0]).toBe(applied && `service_tier = "${applied}"`);
  expect(config).toContain('model_reasoning_effort = "high"');
  const calls = mocks.spawn.mock.calls.map(([options]) => options);
  expect(calls.filter(({ args }) => args[0] === "debug")).toHaveLength(applied ? 1 : 0);
  const turns = calls.filter(({ args }) => args[0] !== "debug");
  expect(turns).toHaveLength(2);
  expect(turns[1]!.args).toContain("resume");
  for (const { args } of turns) {
    expect(args.find((arg: string) => arg.startsWith("service_tier="))).toBe(applied && `service_tier="${applied}"`);
    expect(args.includes("features.fast_mode=true")).toBe(Boolean(applied));
    expect(args.includes("features.ultrafast_mode=true")).toBe(Boolean(applied));
  }
});

// Review runs get v2 subagents pinned to the lead's model; every other run keeps them off.
it.each([
  ["review", "pull_request_opened", true],
  ["incremental_review", "pull_request_synchronize", true],
  ["task", "issue_comment_created", false],
  ["docs_update", "pull_request_merged", false],
])("run type %s on %s enables subagents: %s", async (type, trigger, enabled) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-subagent-test-")); dirs.push(dir);
  mocks.spawn.mockResolvedValue({ exitCode: 0 });
  await codex.run({
    payload: { type, event: { trigger }, push: "disabled", shell: "restricted" },
    resolvedModel: "openai/gpt-6.1-sol",
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState: {}, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  const config = readFileSync(join(dir, ".codex", "config.toml"), "utf8");
  expect(config).toContain(`[agents]\nenabled = ${enabled}`);
  const v2 = config.match(/^multi_agent_v2 = (.*)$/m)?.[1];
  const agents = ['default_subagent_model = "gpt-6.1-sol"', 'default_subagent_reasoning_effort = "medium"', "max_concurrent_threads_per_session = 16"];
  if (enabled) {
    expect(v2).toMatch(/^\{ enabled = true, max_wait_timeout_ms = 600000, default_wait_timeout_ms = 120000, expose_spawn_agent_model_overrides = false, disable_direct_message = true, subagent_developer_instructions = "You are a subagent.*Never spawn agents\..*" \}$/);
    expect(config).toContain(["[agents]", "enabled = true", ...agents].join("\n"));
  } else {
    expect(v2).toBe("false");
  }
  const turns = mocks.spawn.mock.calls.map(([options]) => options.args as string[]);
  expect(turns).toHaveLength(2);
  expect(turns[0]).toContain(enabled ? "--subagents" : "--no-subagents");
  expect(turns[1]).toContain(`agents.enabled=${enabled}`);
  expect(turns[1]).not.toContain(enabled ? "--subagents" : "--no-subagents");
  for (const args of turns) {
    expect(args).toContain(`features.multi_agent_v2=${v2}`);
    for (const entry of agents) expect(args.includes(`agents.${entry.replace(" = ", "=")}`)).toBe(enabled);
  }
});

it("counts lead and subagent usage once across resumes and warns once about lost work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-subagent-usage-")); dirs.push(dir);
  const day = join(dir, ".codex", "sessions", "2026", "11", "11");
  // strictly increasing, so "newest" is the last line written
  let tick = 0;
  const at = () => new Date(Date.parse("2026-11-11T18:00:00Z") + 1000 * tick++).toISOString();
  // rollouts are append-only JSONL, one complete line per record
  const append = (name: string, ...records: object[]) =>
    appendFileSync(join(day, `rollout-${name}.jsonl`), records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  const start = (name: string) => append(name,
    { type: "session_meta", payload: { id: `child-${name}`, session_id: "root", timestamp: at(), source: { subagent: { thread_spawn: { agent_path: `/root/${name}` } } } } },
    { timestamp: at(), type: "event_msg", payload: { type: "task_started" } });
  const tokens = (name: string, input: number, output: number) => append(name,
    { timestamp: at(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } }, rate_limits: { primary: { used_percent: 40 + output, window_minutes: 10_080, resets_at: 1 } } } });
  const done = (name: string) => append(name, { timestamp: at(), type: "event_msg", payload: { type: "task_complete" } });
  const warning = vi.spyOn(log, "warning");
  mocks.spawn.mockImplementation(async ({ args, onStdout }: { args: string[]; onStdout: (chunk: string) => void }) => {
    mkdirSync(day, { recursive: true });
    if (args.includes("resume")) { tokens("fruit", 5_000, 4); start("lime"); tokens("lime", 1_000, 1); done("lime"); }
    else { start("color"); tokens("color", 20_000, 5); done("color"); start("fruit"); tokens("fruit", 3_000, 2); }
    const usage = args.includes("resume")
      ? { input_tokens: 1_600, cached_input_tokens: 600, cache_write_input_tokens: 160, output_tokens: 140 }
      : { input_tokens: 1_000, cached_input_tokens: 400, cache_write_input_tokens: 100, output_tokens: 100 };
    onStdout(`${JSON.stringify({ type: "thread.started", thread_id: "root" })}\n${JSON.stringify({ type: "turn.completed", usage })}\n`);
    return { exitCode: 0 };
  });
  const toolState = initToolState({ owner: "o", name: "r", dir, progressComment: undefined });
  const result = await codex.run({
    payload: { type: "review", event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted" },
    resolvedModel: "openai/gpt-6.1-sol",
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);

  expect(result.usage).toMatchObject({ inputTokens: 24_000, cacheReadTokens: 400, outputTokens: 107 });
  expect(mocks.resumed).toMatchObject({
    usage: { inputTokens: 3_600, cacheReadTokens: 200, outputTokens: 43, costUsd: expect.closeTo(0.00728, 8) },
  });
  const lost = warning.mock.calls.filter(([message]) => String(message).includes("still working"));
  expect(lost).toEqual([["» 1 subagent(s) were still working when codex exited; their work is lost: fruit"]]);
  const stats = renderRunStats({ toolState })!;
  expect(stats.line).toContain("27.6K in · 150 out · 3 subagents");
  // fruit spans both execs but counts once: the run total the end-of-run PATCH reports
  expect(toolState.codexSubagents).toBe(3);
  expect(toolState.codexLeadThreadId).toBe("root");
  // the footer's weekly limit is the session's newest report, not the early read
  expect(currentCodexUsage()).toMatchObject({ usedPercent: 41 });
  expect(stats.details).toMatch(/- Subagents: 3 \(26K in · 10 out\): color \d+s · fruit \d+s \(unfinished\) · lime \d+s\n/);
});

// The repo's codex.subagents.* settings reach the config; 0 turns subagents off.
it.each([
  [{ max: 40, effort: "high" }, ["default_subagent_reasoning_effort = \"high\"", "max_concurrent_threads_per_session = 40"]],
  [{ max: 0, effort: "high" }, null],
])("review subagent limits %j", async (reviewSubagents, agents) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-subagent-limits-")); dirs.push(dir);
  mocks.spawn.mockResolvedValue({ exitCode: 0 });
  await codex.run({
    payload: { type: "review", event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted" },
    resolvedModel: "openai/gpt-6.1-sol", reviewSubagents,
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState: {}, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  const config = readFileSync(join(dir, ".codex", "config.toml"), "utf8");
  const turns = mocks.spawn.mock.calls.map(([options]) => options.args as string[]);
  if (agents) {
    for (const entry of agents) expect(config).toContain(entry);
    for (const args of turns) for (const entry of agents) expect(args).toContain(`agents.${entry.replace(" = ", "=")}`);
  } else {
    expect(config).toMatch(/^multi_agent_v2 = false$/m);
    expect(config).toContain("[agents]\nenabled = false");
    expect(turns[0]).toContain("--no-subagents");
    for (const args of turns) expect(args).toContain("features.multi_agent_v2=false");
  }
});

// codex.speed.fallback_below: Ultrafast runs at Fast when the weekly limit is low or unknown.
it.each([
  [{ usedPercent: 50 }, undefined, "ultrafast"],
  [{ usedPercent: 95 }, undefined, "fast"],
  [{ usedPercent: 85 }, 20, "fast"],
  [{ usedPercent: 85 }, 10, "ultrafast"],
  [null, undefined, "fast"],
  [null, 0, "ultrafast"],
])("weekly usage %j with fallback %s applies %s", async (usage, fallbackBelow, applied) => {
  mocks.usage.mockResolvedValue(usage && { plan: "pro", windowSeconds: 604_800, resetAt: 0, ...usage });
  const dir = mkdtempSync(join(tmpdir(), "codex-speed-fallback-")); dirs.push(dir);
  const codexHome = join(dir, ".codex");
  mocks.codexHome.mockReturnValue({ codexHome, authPath: join(codexHome, "auth.json"), originalRefresh: "fixture" });
  mocks.spawn.mockImplementation(async ({ args }: { args: string[] }) =>
    args[0] === "debug" ? { exitCode: 0, stdout: catalog(["fast", "ultrafast"]) } : { exitCode: 0 });
  await codex.run({
    payload: { type: "review", event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted" },
    resolvedModel: "openai/gpt-6.1-sol", codexSpeed: "ultrafast", codexSpeedFallbackBelow: fallbackBelow,
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState: {}, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  const turns = mocks.spawn.mock.calls.map(([options]) => options.args as string[]).filter((args) => args[0] !== "debug");
  expect(turns).toHaveLength(2);
  for (const args of turns) expect(args).toContain(`service_tier="${applied}"`);
});

// A repo that leaves its model unset runs on Codex's default model; the cap still applies.
it.each([
  [{ usedPercent: 95 }, "fast"],
  [null, "fast"],
  [{ usedPercent: 50 }, "ultrafast"],
])("on Codex's default model, weekly usage %j applies %s", async (usage, applied) => {
  mocks.usage.mockResolvedValue(usage && { plan: "pro", windowSeconds: 604_800, resetAt: 0, ...usage });
  const dir = mkdtempSync(join(tmpdir(), "codex-speed-default-model-")); dirs.push(dir);
  const codexHome = join(dir, ".codex");
  mocks.codexHome.mockReturnValue({ codexHome, authPath: join(codexHome, "auth.json"), originalRefresh: "fixture" });
  mocks.spawn.mockResolvedValue({ exitCode: 0 });
  await codex.run({
    payload: { type: "review", event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted" },
    codexSpeed: "ultrafast",
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState: {}, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  expect(mocks.usage).toHaveBeenCalledOnce();
  const turns = mocks.spawn.mock.calls.map(([options]) => options.args as string[]);
  expect(turns).toHaveLength(2);
  expect(turns[1]).toContain("resume");
  for (const args of turns) expect(args).toContain(`service_tier="${applied}"`);
});

it("never reads the weekly limit on an API-key run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-speed-apikey-")); dirs.push(dir);
  mocks.spawn.mockResolvedValue({ exitCode: 0 });
  await codex.run({
    payload: { type: "review", event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted" },
    resolvedModel: "openai/gpt-6.1-sol", codexSpeed: "ultrafast",
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review the changes" },
    toolState: {}, apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  expect(mocks.usage).not.toHaveBeenCalled();
  for (const [{ args }] of mocks.spawn.mock.calls) expect(args).toContain('service_tier="ultrafast"');
});

it.each([
  ["recovered", true, null],
  ["stalled", false, "429"],
  ["no progress", false, "429"],
  ["failed later", false, "unknown error"],
  ["turn failed", false, "rejected"],
] as const)("distinguishes a retry from a terminal error: %s", async (scenario, success, error) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-retry-")); dirs.push(dir);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  mocks.spawn.mockImplementation(async ({ onStdout, signal }) => {
    const event = (value: object) => onStdout(JSON.stringify(value) + "\n");
    event({ type: "turn.started" });
    if (scenario === "no progress") clock.mockReturnValue(901_000);
    event({ type: "error", message: "429 Reconnecting" });
    if (scenario === "stalled") throw new Error("idle timeout");
    signal.throwIfAborted();
    if (scenario === "turn failed") event({ type: "turn.failed", error: { message: "rejected" } });
    else event({ type: "turn.completed", usage: {} });
    return { exitCode: scenario === "failed later" ? 1 : 0 };
  });
  const result = await codex.run({
    payload: { type: "review", event: { trigger: "pull_request_opened" }, push: "disabled", shell: "restricted" },
    tmpdir: dir, mcpServerUrl: "http://localhost:9999/mcp", instructions: { full: "Review" },
    toolState: initToolState({ owner: "o", name: "r", dir, progressComment: undefined }), apiToken: "", subagentDeniedTools: [],
  } as unknown as AgentRunContext);
  expect(result.success).toBe(success);
  if (error) expect(result.error).toContain(error);
});

it("makes the bundled ripgrep available to review shells without an extra download", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-rg-"));
  dirs.push(dir);
  const bin = join(dir, "codex-path");
  const path = process.env.PATH ?? "";
  vi.stubEnv("PATH", path);
  mocks.install.mockResolvedValue(join(dir, "bin", "codex"));
  await codex.install();
  expect(process.env.PATH).toBe(path);
  mkdirSync(bin);
  appendFileSync(join(bin, process.platform === "win32" ? "rg.exe" : "rg"), "");
  await codex.install();
  await codex.install();
  expect(process.env.PATH).toBe([bin, path].join(delimiter));
});
