import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { maskSecret } from "./secretCommands.ts";

export const LOCAL_TOKEN_ENV = "PULLFROG_MCP_TOKEN";

export function newLocalToken(): string {
  const token = randomBytes(32).toString("base64url");
  maskSecret(token);
  return token;
}

export function openCodeServerAuth() {
  const username = "opencode";
  const password = newLocalToken();
  const authorization = `Basic ${btoa(`${username}:${password}`)}`;
  maskSecret(authorization);
  return {
    env: { OPENCODE_SERVER_USERNAME: username, OPENCODE_SERVER_PASSWORD: password },
    headers: { authorization },
  };
}

export function isAuthorized(request: IncomingMessage, token: string): boolean {
  return request.headers.authorization === `Bearer ${token}`;
}

export interface McpEndpoint {
  url: string;
  token: string;
}
