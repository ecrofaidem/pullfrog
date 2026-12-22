import { createServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type } from "arktype";
import { FastMCP } from "fastmcp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initToolState } from "../toolState.ts";
import { startMcpHttpServer, type ToolContext } from "./server.ts";
import { CODEX_SUBAGENT_REFUSAL } from "./codexSubagentGate.ts";
import { execute, tool } from "./shared.ts";

function getRandomPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return reject(new Error("bad address"));
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function connectMcpClient(url: string, token?: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {});
  const client = new Client({ name: "test-client", version: "0.0.1" });
  // @ts-expect-error — exactOptionalPropertyTypes mismatch: SDK Transport.sessionId?: string vs StreamableHTTPClientTransport getter returning string | undefined
  await client.connect(transport);
  return client;
}

function mockTool(name: string, description: string) {
  return tool({
    name,
    description,
    parameters: type({ value: "string" }),
    execute: execute(async () => ({ ok: true })),
  });
}

describe("MCP server tool registration - integration", () => {
  let server: FastMCP;
  let serverUrl: string;
  const clients: Client[] = [];

  beforeAll(async () => {
    const port = await getRandomPort();
    serverUrl = `http://127.0.0.1:${port}/mcp`;

    server = new FastMCP({ name: "test-server", version: "0.0.1" });
    server.addTool(mockTool("shell", "run shell commands"));
    server.addTool(mockTool("git", "run git commands"));
    server.addTool(mockTool("set_output", "set output"));
    server.addTool(mockTool("select_mode", "select a mode"));
    server.addTool(mockTool("push_branch", "push branch"));
    server.addTool(mockTool("create_pull_request", "create PR"));

    await server.start({
      transportType: "httpStream",
      httpStream: { port, host: "127.0.0.1", endpoint: "/mcp" },
    });
  });

  afterAll(async () => {
    for (const client of clients) {
      try {
        await client.close();
      } catch {
        // best-effort cleanup
      }
    }
    await server.stop();
  });

  it("server exposes all registered tools", async () => {
    const client = await connectMcpClient(serverUrl);
    clients.push(client);
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain("select_mode");
    expect(names).toContain("push_branch");
    expect(names).toContain("create_pull_request");
    expect(names).toContain("shell");
    expect(names).toContain("git");
    expect(names).toContain("set_output");
    expect(names.length).toBe(6);
  });
});

it("authenticates MCP sessions and reserves registered writes for the Codex lead", async () => {
  const dir = process.cwd();
  const state = initToolState({ owner: "o", name: "r", dir, progressComment: undefined });
  const ctx = {
    agentId: "codex", codexSubagents: true, toolState: state, tmpdir: dir, modes: [],
    payload: { type: "review", event: { trigger: "unknown" }, shell: "disabled" },
    repo: { owner: "o", name: "r", data: { default_branch: "main" } }, secretDenyPaths: [],
  } as unknown as ToolContext;
  await using server = await startMcpHttpServer(ctx);
  const denied = await fetch(server.url, { headers: { accept: "text/event-stream" } });
  expect(denied.status).toBe(401);
  const client = await connectMcpClient(server.url, server.token);
  try {
    const child = { "x-codex-turn-metadata": { thread_source: "subagent", parent_thread_id: "root" } };
    const write = { name: "set_output", arguments: { value: "published" } };
    const lead = { "x-codex-turn-metadata": { thread_id: "root", thread_source: "user" } };
    expect((await client.callTool({ ...write, _meta: lead })).isError).toBe(true);
    state.codexLeadThreadId = "root";
    for (const meta of [
      child, {}, { "x-codex-turn-metadata": {} },
      { "x-codex-turn-metadata": { thread_id: "other", thread_source: "user" } },
      { "x-codex-turn-metadata": { thread_id: "root" } },
      { "x-codex-turn-metadata": { thread_id: "root", thread_source: "user", parent_thread_id: "root" } },
      { "x-codex-turn-metadata": { thread_id: "root", thread_source: "subagent" } },
    ]) {
      const result = await client.callTool({ ...write, _meta: meta });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(CODEX_SUBAGENT_REFUSAL);
    }
    expect(state.output).toBeUndefined();
    const read = await client.callTool({ name: "read_file", arguments: { path: "package.json" }, _meta: child });
    expect(JSON.stringify(read.content)).toContain("pullfrog");
    ctx.subagentDeadlineAt = Date.now();
    const late = await client.callTool({ name: "read_file", arguments: { path: "package.json" }, _meta: child });
    expect(late.isError).toBe(true);
    expect(JSON.stringify(late.content)).toContain("unread ranges");
    const result = await client.callTool({ ...write, _meta: lead });
    expect(result.isError).toBeFalsy();
    expect(state.output).toBe("published");
    const refused = await client.callTool({
      name: "create_pull_request_review",
      arguments: { pull_number: 1, body: "test" },
      _meta: lead,
    });
    expect(refused.isError).toBe(true);
    expect(state.reviewRefusal?.error).toContain("placeholder text");
    expect(state.writesInFlight?.size).toBe(0);
  } finally {
    await client.close();
  }
});
