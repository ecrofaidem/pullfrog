import assert from "node:assert/strict";
import * as core from "@actions/core";
import type { AuthorPermission, PushPermission, XrepoConfig } from "../external.ts";
import { log } from "./cli.ts";
import { onExitSignal } from "./exitHandler.ts";
import { acquireNewToken, type GitHubAppPermissions, type OidcCredentials } from "./github.ts";
import { formatPermissions, mirrorRolePermissions } from "./roleMirror.ts";
import { maskSecret } from "./secretCommands.ts";

// re-export for `pullfrog gha token` subcommand
export { acquireNewToken as acquireInstallationToken };
export { revokeGitHubInstallationToken as revokeInstallationToken };

// store MCP token in memory for getGitHubInstallationToken()
let mcpTokenValue: string | undefined;

// single-flight re-acquisition for mid-run 401s, set by resolveTokens on the
// minted path (external GH_TOKEN can't be re-minted, so it stays undefined)
let refreshMcpTokenFn: ((stale: string) => Promise<string>) | undefined;

/**
 * get the refresh function for the MCP token, if re-acquisition is possible.
 * pass to `createOctokit` so a mid-run 401 triggers a refresh + retry (#891).
 */
export function getMcpTokenRefresh(): ((stale: string) => Promise<string>) | undefined {
  return refreshMcpTokenFn;
}

/**
 * get the job-scoped token from action input.
 * this token has permissions defined by the workflow's permissions block.
 *
 * fallback order:
 * 1. INPUT_TOKEN (from workflow `with: token:`)
 * 2. GH_TOKEN (external token override)
 * 3. GITHUB_TOKEN (pre-acquired in tests or from GHA env)
 */
export function getJobToken(): string {
  const inputToken = core.getInput("token");
  if (inputToken) {
    return inputToken;
  }

  // fallback for test environment and local dev
  const fallbackToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (fallbackToken) {
    return fallbackToken;
  }

  throw new Error("token input is required");
}

export type TokenRef = {
  // live getter: after a mid-run re-mint (`refreshGitToken` on an auth-class
  // push failure) the old token is revoked, so this reflects the CURRENT git
  // token — push-class tools (push_branch, push_tags, delete_branch) that read
  // it per call never reuse a stale/revoked snapshot. mirrors the #891
  // githubInstallationToken live getter. see #964.
  gitToken: string;
  mcpToken: string;
  // contents:read token scoped to the cross-repo READ set (clone-for-reference
  // of read-only secondaries). only minted on `--xrepo` runs; undefined
  // otherwise. resolveRepoCtx routes read-tier secondaries to this token.
  readToken?: string | undefined;
  // credential handed to the `gh` MCP tool, scoped to mirror the triggering
  // user's own repo role. undefined below the mirror threshold (read/none),
  // which is what withholds the tool entirely. see roleMirror.ts.
  ghToken?: string | undefined;
  // re-mint the git-scoped token matching `stale` (the write gitToken or the
  // read readToken) for push retries, when GitHub hands out a token its
  // git-over-HTTPS edge never accepts. undefined on the external-GH_TOKEN path
  // (can't be re-minted). single-flight per token.
  refreshGitToken?: ((stale: string) => Promise<string>) | undefined;
  [Symbol.asyncDispose]: () => Promise<void>;
};

type ResolveTokensParams = {
  push: PushPermission;
  readOnlyCli?: boolean;
  workflows?: boolean;
  // the triggering user's repo role, resolved server-side before dispatch. the
  // `gh` token's scope is derived from it; `undefined` withholds the token.
  authorPermission: AuthorPermission | undefined;
  // cross-repo access sets (server-resolved). when present, gitToken + mcpToken
  // are scoped to the WRITE set (∪ primary) and a readToken is minted over the
  // READ set. absent → single-repo, primary-scoped tokens (unchanged).
  xrepo?: XrepoConfig | undefined;
  /**
   * handle to the cross-repo grant the server persisted for this run. required
   * alongside `xrepo`: the mint endpoint refuses a `repos` list without one,
   * because the runner's list is attacker-controlled on a manual dispatch.
   */
  xrepoGrant?: string | undefined;
  /**
   * OIDC credentials stashed by main.ts before the restricted-mode env wipe —
   * the mid-run MCP token refresh mints from this snapshot (#891). null when
   * OIDC isn't available (local dev, external token).
   */
  oidc: OidcCredentials | null;
};

/**
 * resolve tokens for the action run.
 *
 * creates two separate tokens (three on cross-repo runs):
 * - gitToken: contents permission based on `push` setting (assumed exfiltratable)
 *   - push: enabled → contents:write (can push)
 *   - push: disabled → contents:read (read-only)
 * - mcpToken: full installation token - used for GitHub API calls in MCP tools (not exfiltratable)
 * - readToken (xrepo only): contents:read over the read set, for cloning read-tier secondaries
 *
 * on cross-repo runs, gitToken + mcpToken are scoped to the WRITE set (always
 * incl. the primary), so a writable secondary can take PRs; read-only
 * secondaries route through readToken instead.
 *
 * security-conscious users can pass their own token via GH_TOKEN env var or inputs.token.
 */
export async function resolveTokens(params: ResolveTokensParams): Promise<TokenRef> {
  assert(!mcpTokenValue, "tokens are already resolved");

  const externalToken = process.env.GH_TOKEN;

  // external token takes precedence - use for both git and MCP
  if (externalToken) {
    mcpTokenValue = externalToken;

    maskSecret(externalToken);

    log.info("» using external GH_TOKEN for both git and MCP");

    return {
      gitToken: externalToken,
      mcpToken: externalToken,
      // external token is whatever scope the user granted — reuse for reads too.
      readToken: params.xrepo ? externalToken : undefined,
      // the scope is the user's to choose here, but the role threshold still
      // decides whether the agent gets a CLI credential at all.
      ghToken: !params.readOnlyCli && mirrorRolePermissions(params.authorPermission) ? externalToken : undefined,
      async [Symbol.asyncDispose]() {
        mcpTokenValue = undefined;
        // GH_TOKEN isn't acquired here, so it's not revoked here either
      },
    };
  }

  const issued = new Set<string>();
  let disposing: Promise<void> | undefined;
  const dispose = () => {
    if (disposing) return disposing;
    mcpTokenValue = undefined;
    refreshMcpTokenFn = undefined;
    disposing = Promise.all([...issued].map(revokeGitHubInstallationToken))
      .then(() => {}).finally(removeSignalHandler);
    return disposing;
  };
  const removeSignalHandler = onExitSignal(dispose);

  const scopedToken = async (label: string, permissions: GitHubAppPermissions, repos?: string[]) => {
    const history = new Set<string>();
    let current: string;
    let inflight: Promise<string> | undefined;
    const mint = async () => {
      assert(!disposing, "tokens already disposed");
      const fresh = await acquireNewToken({
        permissions, repos, xrepoGrant: repos ? params.xrepoGrant : undefined,
        oidc: history.size ? params.oidc ?? undefined : undefined,
      });
      maskSecret(fresh);
      if (disposing) {
        await revokeGitHubInstallationToken(fresh);
        throw new Error("tokens disposed during refresh");
      }
      issued.add(fresh);
      history.add(fresh);
      if (current && current !== fresh) {
        const previous = current;
        void revokeGitHubInstallationToken(previous).then(() => issued.delete(previous));
      }
      current = fresh;
      if (label === "MCP") mcpTokenValue = fresh;
      log.info(`» acquired ${label} token (${formatPermissions(permissions)})`);
      return fresh;
    };
    await mint();
    return {
      get value() { return current; },
      owns: (token: string) => history.has(token),
      refresh(stale: string) {
        assert(!disposing, "tokens already disposed");
        if (stale !== current) return Promise.resolve(current);
        inflight ??= mint().finally(() => { inflight = undefined; });
        return inflight;
      },
    };
  };
  try {
    const writeRepos = params.xrepo?.write;
    const git = await scopedToken("git", params.push === "disabled"
      ? { contents: "read" }
      : params.workflows === false ? { contents: "write" } : { contents: "write", workflows: "write" }, writeRepos);
    const mcp = await scopedToken("MCP", {
      contents: "write", pull_requests: "write", issues: "write", checks: "write", actions: "write",
    }, writeRepos);
    const ghPermissions = mirrorRolePermissions(params.authorPermission, params.readOnlyCli);
    const gh = ghPermissions ? await scopedToken("gh", ghPermissions) : undefined;
    const read = params.xrepo ? await scopedToken("cross-repo read", { contents: "read" }, params.xrepo.read) : undefined;
    assert(!disposing, "tokens already disposed");
    refreshMcpTokenFn = mcp.refresh;
    return {
      get gitToken() { return git.value; },
      get mcpToken() { return mcp.value; },
      get readToken() { return read?.value; },
      ghToken: gh?.value,
      refreshGitToken(stale) {
        if (read?.owns(stale)) return read.refresh(stale);
        if (git.owns(stale)) return git.refresh(stale);
        throw new Error("Unrecognized git token");
      },
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * get the MCP token from memory.
 * this is the token used for GitHub API calls in MCP tools.
 */
export function getGitHubInstallationToken(): string {
  assert(mcpTokenValue, "tokens not set. call resolveTokens first.");
  return mcpTokenValue;
}

export async function revokeGitHubInstallationToken(token: string): Promise<void> {
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";

  try {
    const response = await fetch(`${apiUrl}/installation/token`, {
      signal: AbortSignal.timeout(10_000),
      method: "DELETE",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok && response.status !== 401) log.warning(`GitHub token revocation returned ${response.status}`);
  } catch (error) {
    log.info(
      `Failed to revoke installation token: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
