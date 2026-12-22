import { constants, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./cli.ts";
import { packageManagerBinDir } from "./packageManager.ts";
import { prependSandboxedPath } from "./sandbox.ts";

function quote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

export function installCodenav(tmpdir: string): boolean {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const bundled = join(here, "codenav.mjs");
    const source = existsSync(bundled) ? bundled : join(here, "..", "codenavCli.ts");
    const bin = packageManagerBinDir(tmpdir);
    const cli = join(bin, `codenav${extname(source)}`);
    const cache = join(tmpdir, "codenav");
    mkdirSync(bin, { recursive: true });
    mkdirSync(cache, { mode: 0o700 });
    copyFileSync(source, cli, constants.COPYFILE_EXCL);
    let compiler = "";
    try {
      compiler = createRequire(import.meta.url).resolve("typescript");
    } catch {}
    writeFileSync(join(bin, "codenav"), [
      "#!/bin/sh",
      `export CODENAV_CACHE=${quote(cache)} CODENAV_TYPESCRIPT=${quote(compiler)}`,
      `exec ${quote(process.execPath)} --no-warnings ${quote(cli)} "$@"`,
      "",
    ].join("\n"), { flag: "wx", mode: 0o755 });
    prependSandboxedPath(bin);
    return true;
  } catch (error) {
    log.info(`» codenav unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
