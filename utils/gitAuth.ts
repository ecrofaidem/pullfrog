import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { AGENT_BIN_DIR_RELPATH } from "../agents/nativeFsDenies.ts";
import { log } from "./cli.ts";
import type { GitAuthServer } from "./gitAuthServer.ts";
import { CHECKOUT_MOVED, checkoutMoved, resolveRepoRoot } from "./sandbox.ts";
import { filterEnv } from "./secrets.ts";
import { $ } from "./shell.ts";
import { spawn } from "./subprocess.ts";

type SafeGitSubcommand = "fetch" | "push";

export const WORKING_TREE_GIT_ENV = { GIT_LFS_SKIP_SMUDGE: "1" };

const SLOW_FETCH_SECONDS = 30;

type GitAuthOptions = {
  token: string;
  cwd?: string;
  refreshGitToken?: ((stale: string) => Promise<string>) | undefined;
  signal?: AbortSignal | undefined;
  input?: string | undefined;
  config?: string[] | undefined;
};

export const TRANSIENT_AUTH_PATTERNS: RegExp[] = [
  /Invalid username or token/,
  /Authentication failed for 'https:\/\/github\.com\//,
];

type GitResult = {
  stdout: string;
  stderr: string;
};

// --- git binary resolution and tamper detection ---

type GitBinaryInfo = {
  path: string;
  sha256: string;
};

let gitBinary: GitBinaryInfo | undefined;

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function resolveGit(): void {
  const resolvedPath = realpathSync(execSync("which git", { encoding: "utf-8" }).trim());
  const sha256 = hashFile(resolvedPath);
  gitBinary = { path: resolvedPath, sha256 };
  log.debug(`» git binary: ${resolvedPath} (sha256: ${sha256.slice(0, 12)}...)`);
}

export function trustedGit(): string {
  return gitBinary ? verifyGitBinary() : "git";
}

export function verifyGitBinary(): string {
  if (!gitBinary) {
    throw new Error("git binary not initialized — call resolveGit() at startup");
  }
  const currentHash = hashFile(gitBinary.path);
  if (currentHash !== gitBinary.sha256) {
    throw new Error(
      `git binary tampered: expected sha256 ${gitBinary.sha256}, got ${currentHash}. ` +
        `path: ${gitBinary.path}`
    );
  }
  return gitBinary.path;
}

// --- hooks isolation ---

const hookSnapshots = new Map<string, string>();
let snapshotCount = 0;

export function snapshotGitHooks(cwd: string): string {
  const commonDir = $(trustedGit(), ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd,
    log: false,
  }).trim();
  const hooksDir = join(commonDir, "hooks");
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) return hooksDir;
  const snapshot = join(tempDir, AGENT_BIN_DIR_RELPATH, "git-hooks", String(snapshotCount++));
  mkdirSync(snapshot, { recursive: true });
  if (existsSync(hooksDir)) cpSync(hooksDir, snapshot, { recursive: true, dereference: true });
  hookSnapshots.set(checkoutKey(cwd), snapshot);
  return snapshot;
}

function checkoutKey(cwd: string): string {
  const root = realpathSync(resolveRepoRoot());
  const dir = realpathSync(cwd);
  const rel = relative(root, dir);
  return rel.startsWith("..") || isAbsolute(rel) ? dir : root;
}

// --- auth server ---

let authServer: GitAuthServer | undefined;

export function setGitAuthServer(server: GitAuthServer): void {
  authServer = server;
}

export async function $git(
  subcommand: SafeGitSubcommand,
  args: string[],
  options: GitAuthOptions
): Promise<GitResult> {
  if (checkoutMoved()) throw new Error(CHECKOUT_MOVED);
  const gitPath = verifyGitBinary();

  if (!authServer) {
    throw new Error("git auth server not initialized — call setGitAuthServer() at startup");
  }

  const cwd = options.cwd ?? process.cwd();
  const hooksDir = hookSnapshots.get(checkoutKey(cwd)) ?? snapshotGitHooks(cwd);

  const code = authServer.register(options.token);
  const scriptPath = authServer.writeAskpassScript(code);

  // -c flags override local .git/config — defense-in-depth against
  // agent-set config that could spawn subprocesses before ASKPASS runs.
  const fullArgs = [
    ...(options.config ?? []).flatMap((entry) => ["-c", entry]),
    "-c",
    "core.fsmonitor=false",
    "-c",
    "credential.helper=",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "core.sshCommand=ssh",
    "-c",
    `core.hooksPath=${hooksDir}`,
    subcommand,
    ...args,
  ];

  log.debug(`git ${fullArgs.join(" ")}`);

  const env = {
    ...filterEnv(),
    GIT_ASKPASS: scriptPath,
    GIT_TERMINAL_PROMPT: "0",
    // blocks env-based git config injection from outer processes.
    // GIT_CONFIG_COUNT=0 blocks the newer KEY_n/VALUE_n mechanism.
    // GIT_CONFIG_PARAMETERS="" clears the legacy quoted-list mechanism.
    // both are needed — they are independent systems.
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: "",
    GIT_ALLOW_PROTOCOL: "https",
  };
  const startedAt = Date.now();
  try {
    const result = await spawn({
      cmd: gitPath,
      args: fullArgs,
      cwd,
      env,
      activityTimeout: 0,
      signal: options.signal,
      input: options.input,
    });

    if (result.stderr.includes("askpass-compromised")) {
      log.info("askpass code was replayed after revoke — token has been revoked");
      throw new Error("git auth failed — askpass code was replayed after revoke, token revoked");
    }

    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim();
      const stdout = result.stdout.trim();
      // stderr is the primary channel for git diagnostics, but in rare cases
      // (e.g. some HTTPS smart-protocol failures) the only useful detail is
      // on stdout — without it the agent / operator sees an empty error.
      // include exit code so we can distinguish e.g. signal-killed (1 with
      // empty output) from a genuine git-level rejection.
      const detail =
        stderr && stdout
          ? `${stderr}\n--- stdout ---\n${stdout}`
          : stderr || stdout || "(no output)";
      const message = `git ${subcommand} failed (exit ${result.exitCode}): ${detail}`;
      log.info(message);
      throw new Error(message);
    }

    return {
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
    };
  } finally {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    if (subcommand === "fetch" && seconds > SLOW_FETCH_SECONDS) {
      log.info(`» git fetch ${args.join(" ")} took ${seconds}s`);
    }
    authServer.revoke(code);
    try {
      unlinkSync(scriptPath);
    } catch {
      // script may already be gone (e.g. tmpdir cleanup raced us)
    }
  }
}

export const SHALLOW_UNREACHABLE_PATTERNS: RegExp[] = [
  /Could not read [a-f0-9]{40,64}/,
  /remote did not send all necessary objects/,
];

export const DEEPEN_RETRY_DEPTH = 1000;

export async function $gitFetchWithDeepen(
  args: string[],
  options: GitAuthOptions,
  label?: string
): Promise<GitResult> {
  try {
    return await $git("fetch", args, options);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // the re-mint cure was wired only into `pushWithRetry`, so a token GitHub's
    // git edge rejects killed `checkout_pr` unrecoverably (92 occurrences, 20
    // runs, 0 re-mints). ONE retry, not the push path's five: the mint revokes
    // the superseded token, and a repo running 60+ concurrent jobs would
    // otherwise multiply mint/revoke traffic against an installation that is
    // already rate-limited. a re-fetch of the same refspec is idempotent. #1115
    if (TRANSIENT_AUTH_PATTERNS.some((p) => p.test(msg)) && options.refreshGitToken) {
      log.info(
        `» ${label ?? "git fetch"} hit an auth error, re-minting the git token and retrying`
      );
      const fresh = await options.refreshGitToken(options.token);
      // recurse rather than calling `$git` directly: auth is negotiated before
      // ref/object negotiation, so the realistic ordering is "token rejected →
      // re-mint → the now-authenticated fetch discovers the shallow clone can't
      // reach the ref". a bare `$git` here would skip the `--deepen` recovery
      // below entirely. clearing `refreshGitToken` keeps the one-retry bound.
      return await $gitFetchWithDeepen(
        args,
        { ...options, token: fresh, refreshGitToken: undefined },
        label
      );
    }
    const isShallowUnreachable = SHALLOW_UNREACHABLE_PATTERNS.some((p) => p.test(msg));
    if (!isShallowUnreachable) throw err;
    const isShallow =
      $("git", ["rev-parse", "--is-shallow-repository"], { log: false }).trim() === "true";
    if (!isShallow) throw err;
    log.info(
      `» ${label ?? "git fetch"} hit shallow-unreachable error, retrying with --deepen=${DEEPEN_RETRY_DEPTH}`
    );
    const retryArgs = args.filter((a) => !a.startsWith("--depth=") && !a.startsWith("--deepen="));
    return await $git("fetch", [`--deepen=${DEEPEN_RETRY_DEPTH}`, ...retryArgs], options);
  }
}

function isPartialClone(): boolean {
  return ["extensions.partialclone", "remote.origin.promisor"].some(
    (key) => $("git", ["config", "--default", "", "--get", key], { log: false }).trim() !== ""
  );
}

function listMissingObjects(params: { revs: string[]; paths?: string[] | undefined }): string[] {
  const pathspec = params.paths ? ["--sparse", "--", ...params.paths] : [];
  const args = ["rev-list", "--quiet", "--objects", "--no-walk", "--missing=print"];
  return $("git", ["--literal-pathspecs", ...args, ...params.revs, ...pathspec], {
    log: false,
  })
    .split("\n")
    .filter((line) => line.startsWith("?"))
    .map((line) => line.slice(1));
}

export async function prefetchPromisedObjects(
  params: GitAuthOptions & { revs: string[]; paths?: string[] | undefined }
): Promise<void> {
  if (!isPartialClone() || params.paths?.length === 0) return;
  let missing = listMissingObjects(params);
  for (let round = 0; missing.length && round < 8; round++) {
    params.signal?.throwIfAborted();
    await $gitFetchWithDeepen(
      [
        "origin",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--stdin",
      ],
      {
        ...params,
        input: `${missing.join("\n")}\n`,
        config: ["fetch.negotiationAlgorithm=noop"],
      },
      "promised objects"
    );
    log.info(`» fetched ${missing.length} promised objects`);
    const remaining = listMissingObjects(params);
    if (remaining.join() === missing.join()) return;
    missing = remaining;
  }
}
