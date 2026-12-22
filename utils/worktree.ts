import { log } from "./cli.ts";
import { $ } from "./shell.ts";

export function dirtyTrackedPaths(params: { cwd?: string } = {}): Set<string> {
  const output = $("git", ["diff", "--name-only", "HEAD"], {
    cwd: params.cwd ?? process.cwd(),
    log: false,
  });
  return new Set(output.split("\n").filter(Boolean));
}

export function restoreDirtiedSince(params: {
  before: Set<string>;
  actor: string;
  cwd?: string;
}): void {
  const cwd = params.cwd ?? process.cwd();
  const dirtied = [...dirtyTrackedPaths({ cwd })].filter((path) => !params.before.has(path));
  if (dirtied.length === 0) return;
  let failed = false;
  $("git", ["restore", "--staged", "--worktree", "--", ...dirtied], {
    cwd,
    log: false,
    onError: (result) => {
      failed = true;
      log.warning(
        `» failed to restore ${dirtied.length} tracked file(s) modified by ${params.actor}: ${result.stderr.trim() || "(no stderr)"}`
      );
    },
  });
  if (failed) return;
  log.info(
    `» restored ${dirtied.length} tracked file(s) modified by ${params.actor}: ${dirtied.join(", ")}`
  );
}
