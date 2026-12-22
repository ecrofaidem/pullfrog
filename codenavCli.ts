import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type * as TS from "typescript";

const OPS = ["def", "impl", "refs", "callers"] as const;
type Op = (typeof OPS)[number];

const USAGE = `usage: codenav <def|impl|refs|callers> <file>:<line>[:<col>] [<symbol>]
  def      where the symbol is defined
  impl     implementations of an interface or abstract member (TypeScript)
  refs     references to the symbol
  callers  functions that call it
covers TypeScript, JavaScript, Vue script blocks and Python; <file> is relative to the current directory.`;

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"];
const PY_EXTENSIONS = [".py", ".pyi"];
const MAX_HITS = 200;
const NEAR_LINES = 10;
const CACHE = process.env.CODENAV_CACHE || mkdtempSync(join(tmpdir(), "pullfrog-nav-"));

type Query = {
  op: Op;
  file: string;
  positions: Position[];
  nearby: Position[];
  shift: number;
  symbol: string;
  root: string;
};

type Position = { line: number; column: number };

type Hit = { file: string; line: number; column: number; caller?: string | undefined };

const MODULE_KINDS: string[] = ["module", "script"];

function parse(argv: string[]): Query {
  const op = OPS.find((candidate) => candidate === argv[0]);
  if (!op)
    throw new Error(`${argv[0] ? `unknown operation "${argv[0]}"` : "no operation"}\n${USAGE}`);
  const target = /^(.+?):(\d+)(?::(\d+))?$/.exec(argv[1] ?? "");
  if (!target?.[1] || !target[2]) throw new Error(`expected <file>:<line>\n${USAGE}`);
  if (!target[3] && !argv[2]) throw new Error(`give a <symbol> or a :<col>\n${USAGE}`);
  const file = resolve(target[1]);
  const ext = extname(file);
  if (!TS_EXTENSIONS.includes(ext) && !PY_EXTENSIONS.includes(ext)) {
    throw new Error(`no navigation for ${ext || "extensionless"} files`);
  }
  if (op === "impl" && PY_EXTENSIONS.includes(ext)) throw new Error("impl is TypeScript-only");
  const lines = readFileSync(file, "utf8").split("\n");
  const given = Number(target[2]) - 1;
  if (lines[given] === undefined) throw new Error(`${target[1]} has no line ${target[2]}`);
  if (target[3] && (Number(target[3]) < 1 || Number(target[3]) > lines[given].length)) {
    throw new Error(`invalid column at ${argv[1]}`);
  }
  const found = target[3]
    ? { positions: [{ line: given, column: Number(target[3]) - 1 }], nearby: [] }
    : symbolPositions(lines, given, argv[2] ?? "");
  const first = found.positions[0] ?? found.nearby[0];
  if (!first) {
    throw new Error(
      `"${argv[2]}" is not within ${NEAR_LINES} lines of ${target[1]}:${target[2]}: ${lines[given].trim()}`
    );
  }
  const lineText = lines[first.line];
  const start = lineText.slice(0, first.column).search(/[\w$]*$/);
  const symbol = /^[\w$]+/.exec(lineText.slice(start))?.[0];
  if (!symbol) throw new Error(`no identifier at ${argv[1]}`);
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dirname(file),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  return { op, file, ...found, shift: first.line - given, symbol, root };
}

function symbolPositions(lines: string[], line: number, symbol: string) {
  const on = (candidate: number) =>
    symbolColumns(lines[candidate] ?? "", symbol).map((column) => ({ line: candidate, column }));
  const nearby = Array.from({ length: NEAR_LINES }, (_, i) => [
    ...on(line - i - 1),
    ...on(line + i + 1),
  ]);
  return { positions: on(line), nearby: nearby.flat() };
}

function symbolColumns(lineText: string, symbol: string): number[] {
  const name = symbol.split(".").pop() ?? "";
  const columns: number[] = [];
  if (!name) return columns;
  const identifier = /[\w$]/;
  for (let i = lineText.indexOf(name); i !== -1; i = lineText.indexOf(name, i + 1)) {
    const before = lineText[i - 1] ?? "";
    const after = lineText[i + name.length] ?? "";
    if (!identifier.test(before) && !identifier.test(after)) columns.push(i);
  }
  return columns;
}

function typescript(query: Query): Hit[] {
  const ts = loadTypescript(query.file);
  const projects = new Map([[findConfig(ts, query.file), new Set([query.file])]]);
  for (const file of query.op === "def" ? [] : grepFiles(query, TS_EXTENSIONS)) {
    const configPath = findConfig(ts, file);
    projects.set(configPath, (projects.get(configPath) ?? new Set([query.file])).add(file));
  }
  const hits: Hit[] = [];
  for (const [configPath, roots] of projects) {
    hits.push(...askProject(ts, { query, configPath, roots: [...roots] }));
    if (hits.length > MAX_HITS) break;
  }
  return hits;
}

function findConfig(ts: typeof TS, file: string): string | undefined {
  const dir = dirname(file);
  return (
    ts.findConfigFile(dir, ts.sys.fileExists) ??
    ts.findConfigFile(dir, ts.sys.fileExists, "jsconfig.json")
  );
}

function vueScripts(text: string): string {
  let scripts = text.replace(/[^\r\n]/g, " ");
  for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const start = match.index + match[0].indexOf(">") + 1;
    scripts = scripts.slice(0, start) + match[1] + scripts.slice(start + match[1].length);
  }
  return scripts;
}

function askProject(
  ts: typeof TS,
  params: { query: Query; configPath: string | undefined; roots: string[] }
): Hit[] {
  const query = params.query;
  const config = params.configPath
    ? ts.getParsedCommandLineOfConfigFile(
        params.configPath,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: () => {},
        }
      )
    : undefined;
  const dir = dirname(params.configPath ?? query.file);
  const options = { ...config?.options, allowJs: true, allowNonTsExtensions: true };
  const nuxt = ts.findConfigFile(dir, ts.sys.fileExists, "nuxt.config.ts");
  if (nuxt && nuxt.startsWith(query.root + sep) && existsSync(join(dirname(nuxt), "app"))) {
    const app = [join(dirname(nuxt), "app", "*")];
    options.paths = { "~/*": app, "@/*": app, ...options.paths };
  }
  const service = ts.createLanguageService(
    {
      getCompilationSettings: () => options,
      getScriptKind: (file) => file.endsWith(".vue") ? ts.ScriptKind.TS : ts.ScriptKind.Unknown,
      getScriptFileNames: () => params.roots,
      getScriptVersion: () => "0",
      getScriptSnapshot: (name) => {
        const text = ts.sys.readFile(name);
        if (text === undefined) return undefined;
        return ts.ScriptSnapshot.fromString(name.endsWith(".vue") ? vueScripts(text) : text);
      },
      getCurrentDirectory: () => dir,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      realpath: (path) => {
        const real = ts.sys.realpath?.(path) ?? path;
        return real.includes(`${sep}node_modules${sep}`) ? path : real;
      },
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    },
    ts.createDocumentRegistry()
  );
  const source = service.getProgram()?.getSourceFile(query.file);
  if (!source) throw new Error(`TypeScript could not load ${query.file}`);
  const hit = (fileName: string, start: number, caller?: string): Hit => {
    const at = service.getProgram()?.getSourceFile(fileName)?.getLineAndCharacterOfPosition(start);
    return { file: fileName, line: at?.line ?? 0, column: at?.character ?? 0, caller };
  };
  const position = (at: Position) => source.getPositionOfLineAndCharacter(at.line, at.column);
  const inText = (at: Position) => {
    const offset = position(at);
    const deepest = (node: TS.Node): TS.Node | undefined =>
      node.getStart(source) <= offset && offset < node.getEnd()
        ? (ts.forEachChild(node, deepest) ?? node)
        : undefined;
    const node = deepest(source) ?? source;
    return (
      service.getSpanOfEnclosingComment(query.file, offset, false) !== undefined ||
      ts.isStringLiteral(node) ||
      ts.isTemplateLiteralToken(node) ||
      ts.isJsxText(node)
    );
  };
  const firstHits = (positions: Position[]) => {
    for (const at of positions) {
      const hits = askTypescript(service, {
        op: query.op,
        file: query.file,
        position: position(at),
        hit,
      });
      if (hits.length) return hits;
    }
    return [];
  };
  const hits = firstHits(
    [...query.positions].sort((a, b) => Number(inText(a)) - Number(inText(b)))
  );
  if (hits.length || !query.positions.every(inText)) return hits;
  return firstHits(query.nearby.filter((at) => !inText(at)));
}

function askTypescript(
  service: TS.LanguageService,
  params: {
    op: Op;
    file: string;
    position: number;
    hit: (fileName: string, start: number, caller?: string) => Hit;
  }
): Hit[] {
  const at = (span: { fileName: string; textSpan: TS.TextSpan }) =>
    params.hit(span.fileName, span.textSpan.start);
  switch (params.op) {
    case "def":
      return (service.getDefinitionAtPosition(params.file, params.position) ?? []).map(at);
    case "impl":
      return (service.getImplementationAtPosition(params.file, params.position) ?? []).map(at);
    case "refs":
      return (service.findReferences(params.file, params.position) ?? []).flatMap((symbol) =>
        symbol.references.filter((ref) => !ref.isDefinition).map(at)
      );
    case "callers":
      return [
        service.prepareCallHierarchy(params.file, params.position) ??
          (service.getDefinitionAtPosition(params.file, params.position) ?? [])
            .filter((target) => !MODULE_KINDS.includes(target.kind))
            .flatMap((target) =>
              [service.prepareCallHierarchy(target.fileName, target.textSpan.start) ?? []].flat()
            ),
      ]
        .flat()
        .flatMap((item) =>
          service.provideCallHierarchyIncomingCalls(item.file, item.selectionSpan.start)
        )
        .flatMap((call) =>
          call.fromSpans.map((span) =>
            params.hit(
              call.from.file,
              span.start,
              MODULE_KINDS.includes(call.from.kind) ? "" : call.from.name
            )
          )
        );
    default:
      return params.op satisfies never;
  }
}

function loadTypescript(file: string): typeof TS {
  try {
    const ts: typeof TS = createRequire(file)("typescript");
    const major = Number(ts.version.split(".")[0]);
    if (major >= 4 && major <= 6) return ts;
  } catch {
  }
  if (process.env.CODENAV_TYPESCRIPT) return createRequire(import.meta.url)(process.env.CODENAV_TYPESCRIPT);
  const dir = installOnce("typescript", (staging) =>
    run("npm", [
      "install",
      "--prefix",
      staging,
      "--no-save",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--loglevel=error",
      "--fetch-retries=1",
      "--fetch-timeout=10000",
      "typescript@5.9.3",
    ])
  );
  return createRequire(join(dir, "package.json"))("typescript");
}

function python(query: Query): Hit[] {
  const dir = installOnce("jedi", (staging) => {
    run("python3", ["-I", "-m", "venv", staging]);
    run(join(staging, "bin", "python3"), [
      "-I",
      "-m",
      "pip",
      "install",
      "--quiet",
      "--disable-pip-version-check",
      "--only-binary=:all:",
      "--retries=1",
      "--timeout=10",
      "jedi==0.19.2",
      "parso==0.8.8",
    ]);
  });
  const lines = readFileSync(query.file, "utf8").split("\n");
  const codePoints = (at: Position) => ({
    line: at.line,
    column: [...lines[at.line].slice(0, at.column)].length,
  });
  const output = run(join(dir, "bin", "python3"), [
    "-I",
    "-c",
    JEDI,
    query.op,
    query.file,
    JSON.stringify(query.positions.map(codePoints)),
    JSON.stringify(query.nearby.map(codePoints)),
    query.symbol,
    query.root,
    String(MAX_HITS + 1),
  ]);
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const hit: { file: string; line: number; column: number; caller: string | null } =
        JSON.parse(line);
      return {
        file: hit.file,
        line: hit.line - 1,
        column: hit.column,
        caller: hit.caller ?? undefined,
      };
    });
}

const JEDI = `
import ast, json, re, subprocess, sys
from pathlib import Path
import jedi, parso

op, path, given, nearby, symbol, root, limit = sys.argv[1:]
given, nearby = json.loads(given), json.loads(nearby)
project = jedi.Project(root)
scripts = {}

def script(file):
    if file not in scripts:
        scripts[file] = jedi.Script(path=file, project=project)
    return scripts[file]

def emit(file, line, column, caller=None):
    print(json.dumps({"file": file, "line": line, "column": column, "caller": caller}))

def resolve(positions):
    for at in positions:
        targets = [d for d in script(path).goto(at["line"] + 1, at["column"], follow_imports=True) if d.module_path]
        if targets:
            return targets
    return []

def is_name(tree, at):
    leaf = tree.get_leaf_for_position((at["line"] + 1, at["column"] + 1))
    return leaf is not None and leaf.type == "name"

targets = resolve(given)
if not targets:
    tree = parso.parse(open(path, encoding="utf-8", errors="replace").read())
    if any(is_name(tree, at) for at in given):
        sys.exit(0)
    targets = resolve(nearby)
if not targets:
    sys.exit(0)
if op == "def":
    for d in targets:
        emit(str(d.module_path), d.line, d.column)
    sys.exit(0)
keys = {(str(d.module_path), d.line, d.column) for d in targets}
names = {symbol, *(d.name for d in targets)}
patterns = [arg for name in names for arg in ("-e", name)]
grep = subprocess.run(["git", "grep", "-l", "-z", "-I", "-w", "-F", "--untracked", *patterns, "--", "*.py", "*.pyi"], cwd=root, capture_output=True)
if grep.returncode not in (0, 1):
    sys.exit(grep.stderr.decode(errors="replace"))

def matches(file):
    source = Path(file).read_text(encoding="utf-8", errors="replace")
    aliases = set(names)
    if " as " in source:
        try:
            aliases.update(node.asname for node in ast.walk(ast.parse(source)) if isinstance(node, ast.alias) and node.name in names and node.asname)
        except SyntaxError:
            pass
    pattern = re.compile(r"\\b(?:" + "|".join(map(re.escape, aliases)) + r")\\b")
    for at, text in enumerate(source.splitlines(), 1):
        for match in pattern.finditer(text):
            yield at, text, match

found = 0
for rel in grep.stdout.decode(errors="replace").split("\\0"):
    if not rel:
        continue
    file = f"{root}/{rel}"
    for at, text, match in matches(file):
        if (file, at, match.start()) in keys:
            continue
        if op == "callers" and not text[match.end():].lstrip().startswith("(") and not re.search(r"@[\\w.]*$", text[:match.start()]):
            continue
        try:
            if not any((str(d.module_path), d.line, d.column) in keys for d in script(file).goto(at, match.start(), follow_imports=True)):
                continue
            context = script(file).get_context(at, match.start()) if op == "callers" else None
        except Exception:
            continue
        emit(file, at, match.start(), None if context is None else "" if context.type == "module" else context.name)
        found += 1
        if found >= int(limit):
            sys.exit(0)
`;

function grepFiles(query: Query, extensions: string[]): string[] {
  const result = spawnSync(
    "git",
    [
      "grep",
      "-l",
      "-z",
      "-w",
      "-F",
      "--untracked",
      "-I",
      "-e",
      query.symbol,
      "--",
      ...extensions.map((e) => `*${e}`),
    ],
    { cwd: query.root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  );
  if (result.status !== 0 && result.status !== 1) throw result.error ?? new Error(result.stderr || "git grep failed");
  return result.stdout
    .split("\0")
    .filter(Boolean)
    .map((path) => join(query.root, path));
}

function installOnce(name: string, build: (staging: string) => void): string {
  const dir = join(CACHE, name);
  if (existsSync(dir)) return dir;
  mkdirSync(CACHE, { recursive: true });
  const staging = mkdtempSync(`${dir}.`);
  try {
    build(staging);
    renameSync(staging, dir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (!existsSync(dir)) throw error;
  }
  return dir;
}

function run(command: string, argv: string[]): string {
  const result = spawnSync(command, argv, { encoding: "utf8", timeout: 45_000, maxBuffer: 64 * 1024 * 1024 });
  if (result.status === 0) return result.stdout;
  const detail = (result.stderr || result.error?.message || "")
    .trim()
    .split("\n")
    .slice(-10)
    .join("\n");
  throw new Error(`${command} ${argv[0]} failed: ${detail}`);
}

function dedupe(hits: Hit[]): Hit[] {
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = `${hit.file}:${hit.line}:${hit.column}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function format(query: Query, hits: Hit[]): string {
  const files = new Map<string, string[]>();
  const lines = hits.slice(0, MAX_HITS).map((hit) => {
    let text = files.get(hit.file);
    if (!text) {
      text = existsSync(hit.file) ? readFileSync(hit.file, "utf8").split("\n") : [];
      files.set(hit.file, text);
    }
    const path = hit.file.startsWith(query.root + sep)
      ? relative(process.cwd(), hit.file)
      : hit.file;
    const caller = hit.caller ? `${hit.caller}: ` : "";
    return `${path}:${hit.line + 1}:${hit.column + 1}: ${caller}${(text[hit.line] ?? "").trim()}\n`;
  });
  const more = hits.length > MAX_HITS ? `codenav: first ${MAX_HITS} shown\n` : "";
  return lines.join("") + more;
}

function deprioritize(): void {
  if (process.platform !== "linux") return;
  try {
    writeFileSync("/proc/self/oom_score_adj", "1000");
  } catch {
  }
}

const args = process.argv.slice(2);
let exitCode = 2;
try {
  deprioritize();
  const query = parse(args);
  if (query.shift) {
    process.stderr.write(
      `codenav: "${query.symbol}" is not on ${args[1]}; using the nearest lines that have it\n`
    );
  }
  const hits = dedupe(
    PY_EXTENSIONS.includes(extname(query.file)) ? python(query) : typescript(query)
  );
  exitCode = hits.length ? 0 : 1;
  if (hits.length) process.stdout.write(format(query, hits));
  else process.stderr.write("codenav: no results\n");
} catch (error) {
  process.stderr.write(`codenav: ${error instanceof Error ? error.message : String(error)}\n`);
}
if (!process.env.CODENAV_CACHE) rmSync(CACHE, { recursive: true, force: true });
process.exitCode = exitCode;
