import type { FastMCP } from "fastmcp";
import { SUBAGENT_TIME_UP } from "../agents/shared.ts";
import type { ToolContext } from "./server.ts";
import { handleToolError } from "./shared.ts";

type RawRequest = { params?: { name?: unknown; _meta?: Record<string, unknown> } };
type RequestHandler = (request: RawRequest, extra: unknown) => Promise<unknown>;

export const CODEX_SUBAGENT_REFUSAL =
  "subagents may not call state-changing Pullfrog tools. report what you found to the agent that spawned you, and it will act on it.";

function fromRootThread(request: RawRequest, lead: string | undefined): boolean {
  const turn = request.params?._meta?.["x-codex-turn-metadata"];
  if (!lead || typeof turn !== "object" || turn === null || Array.isArray(turn)) return false;
  return (
    "thread_id" in turn && turn.thread_id === lead &&
    "thread_source" in turn && turn.thread_source === "user" &&
    !("parent_thread_id" in turn)
  );
}

export function gateCodexSubagents(params: {
  server: FastMCP;
  mutating: ReadonlySet<string>;
  ctx: ToolContext;
}): void {
  params.server.on("connect", (event) => {
    const handlers: Map<string, RequestHandler> = event.session.server["_requestHandlers"];
    const callTool = handlers.get("tools/call");
    if (!callTool)
      throw new Error("codex subagent gate: the MCP session registered no tools/call handler");
    handlers.set("tools/call", (request, extra) => {
      const name = request.params?.name;
      if (!fromRootThread(request, params.ctx.toolState.codexLeadThreadId)) {
        if (typeof name === "string" && params.mutating.has(name))
          return Promise.resolve(handleToolError(CODEX_SUBAGENT_REFUSAL));
        if (params.ctx.subagentDeadlineAt !== undefined && Date.now() >= params.ctx.subagentDeadlineAt)
          return Promise.resolve(handleToolError(SUBAGENT_TIME_UP));
      }
      return callTool(request, extra);
    });
  });
}
