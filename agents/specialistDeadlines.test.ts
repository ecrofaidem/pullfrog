import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { transform } from "esbuild";
import { expect, it, vi } from "vitest";
import { LOCAL_TOKEN_ENV } from "../utils/localAuth.ts";
import { buildClaudePretoolGateSource } from "./claudePretoolGate.ts";
import { startGateServer } from "./gateServer.ts";
import { buildOpencodeSubagentGateSource } from "./opencodePlugin.ts";
import { type AgentRunContext, MAX_POST_RUN_RETRIES, SPECIALIST_BUDGET_MS, subagentDeadline } from "./shared.ts";

function context() {
  return {
    payload: { shell: "disabled" },
    subagentDeniedTools: ["checkout_pr"],
    toolState: {},
    mcpToken: "test-token",
    checkDocsBudget: async () => "Finish your review",
  } as unknown as AgentRunContext;
}

it("reserves up to five minutes for the lead, scaled down for short runs", () => {
  expect(subagentDeadline(3_600_000, 0)).toBe(3_300_000);
  expect(subagentDeadline(160_000, 60_000)).toBe(140_000);
});

it("keeps all Claude stop retries while background specialists are still working", async () => {
  const ctx = context();
  await using gate = await startGateServer(ctx);
  const stop = async () => (await fetch(gate.url, { headers: { authorization: `Bearer ${ctx.mcpToken}` } })).json();
  const tasks = (ambient: boolean) => gate.trackTask({
    subtype: "background_tasks_changed",
    tasks: [{ task_type: "local_agent", ambient }, { task_type: "shell" }],
  });
  tasks(false);
  for (let i = 0; i <= MAX_POST_RUN_RETRIES; i++) expect(await stop()).toEqual({ block: false });
  tasks(true);
  for (let i = 0; i < MAX_POST_RUN_RETRIES; i++) expect(await stop()).toMatchObject({ block: true });
  expect(await stop()).toEqual({ block: false });
});

it("enforces the time limit and lead-only tools through the installed Claude hook", async () => {
  const ctx = context();
  await using gate = await startGateServer(ctx);
  const source = buildClaudePretoolGateSource(ctx.subagentDeniedTools);
  const call = async (tool_name: string, agent_id?: string) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      env: { PULLFROG_GATE_URL: gate.url, [LOCAL_TOKEN_ENV]: ctx.mcpToken },
      timeout: 5000,
    });
    const exit = once(child, "close");
    const error = text(child.stderr);
    child.stdin.end(JSON.stringify({ tool_name, agent_id, agent_type: "reviewfrog", tool_input: { subagent_type: "reviewfrog" } }));
    const [code] = await exit;
    return { code, error: await error };
  };
  expect((await fetch(new URL("/pretool?agent=1", gate.url))).status).toBe(401);
  expect(await call("Read", "1")).toEqual({ code: 0, error: "" });
  expect(await call("mcp__pullfrog__checkout_pr", "1")).toMatchObject({ code: 2, error: expect.stringContaining("reserved for the lead") });
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + SPECIALIST_BUDGET_MS);
  try {
    expect((await call("Read", "1")).code).toBe(2);
    expect((await call("Agent")).code).toBe(2);
    expect((await call("Read", "2")).code).toBe(0);
    ctx.subagentDeadlineAt = Date.now();
    expect((await call("Read", "2")).code).toBe(2);
    expect((await call("mcp__pullfrog__checkout_pr")).code).toBe(0);
  } finally {
    now.mockRestore();
  }
}, 15_000);

it("lets only the lead continue in OpenCode during the submission window", async () => {
  const ctx = context();
  ctx.subagentDeadlineAt = Date.now();
  const { code } = await transform(buildOpencodeSubagentGateSource(ctx), { loader: "ts", format: "esm" });
  const plugin = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const before = (await plugin.default())["tool.execute.before"];
  await before({ tool: "read", sessionID: "lead" });
  await expect(before({ tool: "task", sessionID: "lead" })).rejects.toThrow("Finish the remaining work");
  await expect(before({ tool: "read", sessionID: "child" })).rejects.toThrow("Return your findings");
  await before({ tool: "pullfrog_create_pull_request_review", sessionID: "lead" });
});
