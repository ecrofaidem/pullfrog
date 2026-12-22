import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, readlinkSync, statSync } from "node:fs";
import { devNull, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
  AGENT_BIN_DIR_RELPATH,
  HOOK_ASSET_TMPDIR_RELPATHS,
  OPENCODE_BIN_DIR_RELPATH,
} from "../agents/nativeFsDenies.ts";
import { linkNpm } from "./install.ts";
import { log } from "./log.ts";
import { spawn } from "./subprocess.ts";

export type SandboxMethod = "unshare" | "sudo-unshare" | "userns-unshare" | "none";

const DROP_ALL_PRIVS = [
  "--no-new-privs",
  "--bounding-set",
  "-all",
  "--inh-caps",
  "-all",
  "--ambient-caps",
  "-all",
];

let detectedSandboxMethod: SandboxMethod | undefined;

let usernsProbeError: string | undefined;

export function getUsernsProbeError(): string | undefined {
  return usernsProbeError;
}

export function getSandboxMethod(): SandboxMethod {
  return detectSandboxMethod();
}

function isRootControlled(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.uid !== 0) return false;
    if (stat.isSymbolicLink()) {
      return (
        isRootControlled(dirname(path)) &&
        isRootControlled(resolve(dirname(path), readlinkSync(path)))
      );
    }
    const sticky = stat.isDirectory() && (stat.mode & 0o1000) !== 0;
    if ((stat.mode & 0o022) !== 0 && !sticky) return false;
    return dirname(path) === path || isRootControlled(dirname(path));
  } catch {
    return false;
  }
}

let rootControlledDirs: string[] | undefined;

function getRootControlledDirs(): string[] {
  rootControlledDirs ??= (process.env.PATH ?? "")
    .split(delimiter)
    .filter(
      (dir) => isAbsolute(dir) && isRootControlled(dir) && (statSync(dir).mode & 0o022) === 0
    );
  return rootControlledDirs;
}

export function trustedBinary(name: string): string {
  const path = getRootControlledDirs()
    .map((dir) => join(dir, name))
    .find((candidate) => isRootControlled(candidate));
  if (!path) throw new Error(`no \`${name}\` on PATH in a directory only root can write`);
  return path;
}

let fullPath: string | undefined;
let narrowedPath: string | undefined;

export function narrowProcessPath(tempDir: string): void {
  if (process.env.CI !== "true" || process.platform !== "linux") return;
  const bin = join(tempDir, AGENT_BIN_DIR_RELPATH);
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(tempDir, OPENCODE_BIN_DIR_RELPATH), { recursive: true });
  copyFileSync(process.execPath, join(bin, "node"));
  linkNpm(bin);
  fullPath ??= process.env.PATH;
  narrowedPath = [bin, ...getRootControlledDirs()].join(delimiter);
  process.env.PATH = narrowedPath;
  process.env.GIT_CONFIG_GLOBAL = devNull;
  process.env.SHLVL = "2";
}

function sandboxedPath(path: string): string {
  return narrowedPath && fullPath ? path.replace(narrowedPath, () => fullPath ?? "") : path;
}

export function prependSandboxedPath(dir: string): void {
  const path = fullPath ?? process.env.PATH ?? "";
  if (path.split(delimiter).includes(dir)) return;
  if (fullPath) fullPath = `${dir}${delimiter}${path}`;
  else process.env.PATH = `${dir}${delimiter}${path}`;
}

function probeMethod(method: Exclude<SandboxMethod, "none">) {
  const invocation = buildSandboxInvocation({
    command: "true",
    seal: true,
    env: { PATH: process.env.PATH },
    method,
    gitWritable: true,
  });
  return spawnSync(invocation.bin, invocation.args, {
    env: invocation.env,
    timeout: 10_000,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

export function detectSandboxMethod(): SandboxMethod {
  if (detectedSandboxMethod !== undefined) {
    return detectedSandboxMethod;
  }

  if (process.env.CI !== "true") {
    detectedSandboxMethod = "none";
    log.debug("sandbox disabled (CI !== true)");
    return "none";
  }

  try {
    if (probeMethod("unshare").status === 0) {
      detectedSandboxMethod = "unshare";
      log.debug("PID namespace isolation enabled (unprivileged unshare)");
      return "unshare";
    }
  } catch {
  }

  try {
    if (probeMethod("sudo-unshare").status === 0) {
      detectedSandboxMethod = "sudo-unshare";
      log.debug("PID namespace isolation enabled (sudo unshare)");
      return "sudo-unshare";
    }
  } catch {
  }

  try {
    const result = probeMethod("userns-unshare");
    if (result.status === 0) {
      detectedSandboxMethod = "userns-unshare";
      log.debug("PID namespace isolation enabled (unprivileged userns unshare)");
      return "userns-unshare";
    }
    usernsProbeError = result.stderr?.toString().trim() || result.error?.message;
  } catch (error) {
    usernsProbeError = error instanceof Error ? error.message : String(error);
  }

  detectedSandboxMethod = "none";
  log.info("PID namespace isolation not available");
  return "none";
}

const PROC_CLEANUP =
  "for i in 1 2 3 4; do grep -q ' - proc ' /proc/self/mountinfo 2>/dev/null || break; " +
  "umount -R /proc 2>/dev/null || break; done; mount -t proc proc /proc 2>/dev/null;";

const SOCKET_CLEANUP = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/var/run/podman/podman.sock",
  "/run/podman/podman.sock",
  "/run/containerd/containerd.sock",
  "/var/run/crio/crio.sock",
]
  .map((path) => `mount --bind /dev/null ${path} 2>/dev/null;`)
  .join(" ");

function buildFsMounts(options: { gitWritable: boolean; shimWritable: boolean }): string {
  return [
    sealedParentMounts(),
    `mkdir -p /var/lib/pullfrog 2>/dev/null;`,
    `mount -t tmpfs tmpfs /var/lib/pullfrog 2>/dev/null;`,
    `[ -n "$RUNNER_TEMP" ] && [ -d "$RUNNER_TEMP/_runner_file_commands" ] && mount -t tmpfs tmpfs "$RUNNER_TEMP/_runner_file_commands" 2>/dev/null;`,
    options.gitWritable ? "" : gitReadOnlyMount(),
    options.shimWritable ? "" : shimMount(),
    hookMounts(),
    `cd "$PWD" 2>/dev/null;`,
  ]
    .filter(Boolean)
    .join(" ");
}

function hookMounts(): string {
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) return "";
  return HOOK_ASSET_TMPDIR_RELPATHS.map((rel) => {
    const path = join(tempDir, rel).replace(/'/g, "'\\''");
    return `[ -e '${path}' ] && mount --bind '${path}' '${path}' 2>/dev/null && mount -o remount,bind,ro '${path}' 2>/dev/null;`;
  }).join(" ");
}

const SHIM_DIR_RELPATH = "pm-bin";

function sealedParentMounts(): string {
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) return "";
  const parents = [SHIM_DIR_RELPATH, ...HOOK_ASSET_TMPDIR_RELPATHS].flatMap((rel) => {
    const parts = rel.split("/");
    return parts.map((_, depth) => join(tempDir, ...parts.slice(0, depth)));
  });
  for (let dir = tempDir; dirname(dir) !== "/" && !isRootControlled(dirname(dir)); ) {
    dir = dirname(dir);
    parents.push(dir);
  }
  return [...new Set(parents)]
    .sort((a, b) => a.length - b.length)
    .map(shQuote)
    .map((dir) => `[ -d ${dir} ] && mount --rbind ${dir} ${dir} 2>/dev/null;`)
    .join(" ");
}

function gitReadOnlyMount(): string {
  const escaped = resolveRepoRoot().replace(/'/g, "'\\''");
  const bind = `[ -e '${escaped}/.git' ] && mount --bind '${escaped}/.git' '${escaped}/.git' 2>/dev/null && mount -o remount,bind,ro '${escaped}/.git' 2>/dev/null;`;
  if (!gitDirId) return bind;
  return `${bind} [ "$(stat -L -c %d:%i '${escaped}/.git' 2>/dev/null)" = ${gitDirId} ] || { echo ${shQuote(CHECKOUT_MOVED)} >&2; exit 1; };`;
}

export const CHECKOUT_MOVED =
  "the checkout or a directory above it was moved during this run, so its .git can no longer be trusted";

let gitDirId: string | undefined;

function readGitDirId(): string | undefined {
  const gitDir = join(resolveRepoRoot(), ".git");
  const result = spawnSync("stat", ["-L", "-c", "%d:%i", gitDir], { encoding: "utf-8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export function recordGitDir(): void {
  gitDirId ??= readGitDirId();
}

export function checkoutMoved(): boolean {
  return gitDirId !== undefined && readGitDirId() !== gitDirId;
}

function shimMount(): string {
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) return "";
  const dir = join(tempDir, SHIM_DIR_RELPATH).replace(/'/g, "'\\''");
  return `[ -d '${dir}' ] && mount --bind '${dir}' '${dir}' 2>/dev/null && mount -o remount,bind,ro '${dir}' 2>/dev/null;`;
}

let _repoRoot: string | undefined;
export function resolveRepoRoot(): string {
  if (_repoRoot) return _repoRoot;
  const fromEnv = process.env.GITHUB_WORKSPACE;
  if (fromEnv) {
    _repoRoot = fromEnv;
    return _repoRoot;
  }
  try {
    _repoRoot = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf-8",
    }).stdout?.trim();
  } catch {
  }
  if (!_repoRoot) _repoRoot = process.cwd();
  return _repoRoot;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function execCommand(cmd: string, args: string[]): string {
  return `exec ${shQuote(cmd)} ${args.map(shQuote).join(" ")}`;
}

export function buildSandboxInvocation(params: {
  command: string;
  seal: boolean;
  env: Record<string, string | undefined>;
  method: Exclude<SandboxMethod, "none">;
  gitWritable: boolean;
  shimWritable?: boolean;
  deadlineMs?: number | undefined;
}): { bin: string; args: string[]; env: Record<string, string | undefined> } {
  const bash = trustedBinary("bash");
  const setpriv = shQuote(trustedBinary("setpriv"));
  const unshare = trustedBinary("unshare");
  const setup =
    `exec </dev/null; export PATH=${shQuote(getRootControlledDirs().join(delimiter))}; ` +
    `${PROC_CLEANUP} ${SOCKET_CLEANUP} ${buildFsMounts({ gitWritable: params.gitWritable, shimWritable: params.shimWritable ?? false })}`;
  const bounded =
    params.deadlineMs === undefined
      ? params.command
      : `exec ${shQuote(trustedBinary("timeout"))} -k 5 ${Math.ceil(params.deadlineMs / 1000) + 1} ${shQuote(bash)} -c ${shQuote(params.command)}`;
  const command = params.env.PATH
    ? `export PATH=${shQuote(sandboxedPath(params.env.PATH))}; ${bounded}`
    : bounded;
  const sealedBash = `${shQuote(bash)} -c ${shQuote(command)}`;

  if (params.method === "unshare") {
    const sealed = params.seal
      ? `exec ${setpriv} ${DROP_ALL_PRIVS.join(" ")} ${sealedBash}`
      : command;
    return {
      bin: unshare,
      args: ["--pid", "--fork", "--mount-proc", bash, "--norc", "-c", `${setup} ${sealed}`],
      env: params.env,
    };
  }

  if (params.method === "userns-unshare") {
    return {
      bin: unshare,
      args: [
        "--user",
        "--map-root-user",
        "--pid",
        "--fork",
        "--mount",
        bash,
        "--norc",
        "-c",
        `${setup} exec ${setpriv} ${DROP_ALL_PRIVS.join(" ")} ${sealedBash}`,
      ],
      env: params.env,
    };
  }

  const envArgs: string[] = [];
  for (const [k, v] of Object.entries(params.env)) {
    if (v !== undefined) {
      envArgs.push(`${k}=${v}`);
    }
  }
  const username = userInfo().username;
  const sealed = params.seal ? `exec ${setpriv} --no-new-privs ${sealedBash}` : command;
  return {
    bin: trustedBinary("sudo"),
    args: [
      trustedBinary("env"),
      ...envArgs,
      unshare,
      "--pid",
      "--fork",
      "--mount-proc",
      bash,
      "--norc",
      "-c",
      `${setup} exec su -p -s ${shQuote(bash)} ${username} -c ${shQuote(sealed)}`,
    ],
    env: {},
  };
}

export function spawnGitSandboxedSync(params: {
  cmd: string;
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string | undefined;
  encoding: BufferEncoding;
  maxBuffer: number;
  method: Exclude<SandboxMethod, "none">;
}): SpawnSyncReturns<string> {
  const invocation = buildSandboxInvocation({
    command: execCommand(params.cmd, params.args),
    seal: true,
    env: params.env,
    method: params.method,
    gitWritable: true,
  });
  return spawnSync(invocation.bin, invocation.args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: params.encoding,
    cwd: params.cwd,
    env: invocation.env,
    maxBuffer: params.maxBuffer,
  });
}

export function buildSandboxedCommand(params: {
  cmd: string;
  args: string[];
  env: Record<string, string | undefined>;
  shimWritable?: boolean;
  gitWritable?: boolean;
  deadlineMs: number;
}): { cmd: string; args: string[]; env: Record<string, string | undefined>; timeout: number } {
  const method = detectSandboxMethod();
  if (method === "none") {
    const path = params.env.PATH;
    return {
      cmd: params.cmd,
      args: params.args,
      env: path ? { ...params.env, PATH: sandboxedPath(path) } : params.env,
      timeout: params.deadlineMs,
    };
  }
  const invocation = buildSandboxInvocation({
    command: execCommand(params.cmd, params.args),
    seal: true,
    env: params.env,
    method,
    gitWritable: params.gitWritable ?? false,
    shimWritable: params.shimWritable ?? false,
    deadlineMs: params.deadlineMs,
  });
  return {
    cmd: invocation.bin,
    args: invocation.args,
    env: invocation.env,
    timeout: params.deadlineMs,
  };
}

export async function runSandboxedCommand(params: {
  cmd: string;
  args: string[];
  env: Record<string, string | undefined>;
  shimWritable?: boolean;
  gitWritable?: boolean;
  deadlineMs: number;
  echo?: boolean;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const echo = (stream: NodeJS.WriteStream) => (chunk: string) => {
    if (params.echo) stream.write(chunk);
  };
  try {
    return await spawn({
      ...buildSandboxedCommand(params),
      killGroup: true,
      activityTimeout: 0,
      onStdout: echo(process.stdout),
      onStderr: echo(process.stderr),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: -1, stdout: "", stderr: message };
  }
}
