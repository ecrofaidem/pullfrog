import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { installCodenav } from "./codenav.ts";

const root = mkdtempSync(join(tmpdir(), "reviewer's project-"));
const cwd = join(root, "pr");
const originalPath = process.env.PATH;

beforeAll(() => {
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, "dashboard", "app"), { recursive: true });
  mkdirSync(join(cwd, "dashboard", "tests"));
  expect(installCodenav(root)).toBe(true);
  for (const [file, text] of Object.entries({
    "fn.ts": "export function lookup(id: number) {\n  return String(id)\n}\nexport interface Store { read(id: number): string }",
    "use.ts": "import { lookup as alias, type Store } from './fn'\nexport class SqlStore implements Store {\n read(id: number) { return alias(id) }\n}",
    "direct.ts": "import {lookup} from './fn'\nconst direct = () => lookup(1)",
    "other.ts": "function lookup(value: string) { return value }\nfunction unrelated() { return lookup('x') }",
    "dashboard/nuxt.config.ts": "export default {}",
    "dashboard/tsconfig.json": '{"extends":"./.nuxt/tsconfig.json"}',
    "dashboard/tests/tsconfig.json": '{"extends":"../tsconfig.json"}',
    "dashboard/app/helper.ts": "export function readName() { return 'a' }",
    "dashboard/app/view.vue": '<template>{{ readName() }}</template>\n<script setup lang="ts">\nimport { readName } from "~/helper"\nconst name = readName()\n</script>',
    "dashboard/tests/helper.test.ts": 'import { readName } from "@/helper"\nreadName()',
    "fn.py": "def lookup(n):\n    return str(n)",
    "direct.py": "from fn import lookup\ndef direct(x):\n    return lookup(x)",
    "use.py": "from fn import lookup as alias\ndef caller(x):\n    return alias(x)",
    "other.py": "def lookup(x): return x\ndef unrelated(): return lookup('x')",
  })) writeFileSync(join(cwd, file), text);
});

afterAll(() => {
  process.env.PATH = originalPath;
  rmSync(root, { recursive: true, force: true });
});

function nav(...args: string[]) {
  return spawnSync("codenav", args, { cwd, encoding: "utf8", timeout: 15_000 });
}

it("resolves direct and renamed callers without including unrelated namesakes", () => {
  const result = nav("callers", "fn.ts:1", "lookup");
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("direct.ts:2:");
  expect(result.stdout).toContain("use.ts:3:");
  expect(result.stdout).not.toContain("other.ts");
});

it("finds implementations, definitions by column, and references near a moved line", () => {
  expect(nav("impl", "fn.ts:4", "Store").stdout).toContain("use.ts:2:");
  expect(nav("def", "use.ts:3:28").stdout).toContain("fn.ts:1:");
  const refs = nav("refs", "fn.ts:2", "lookup");
  expect(refs.stderr).toContain("nearest lines");
  expect(refs.stdout).toContain("use.ts:3:");
  expect(nav("refs", "fn.ts:2", "nothing").status).toBe(2);
}, 20_000);

it("resolves Nuxt aliases across Vue scripts and nested test configs before Nuxt generates types", () => {
  const calls = nav("callers", "dashboard/app/helper.ts:1", "readName");
  expect(calls.stdout).toContain("dashboard/app/view.vue:4:");
  expect(calls.stdout).toContain("dashboard/tests/helper.test.ts:2:");
  expect(calls.stdout).not.toContain("dashboard/app/view.vue:1:");
  expect(nav("def", "dashboard/app/view.vue:4", "readName").stdout).toContain("dashboard/app/helper.ts:1:");
}, 15_000);

const python = spawnSync("python3", ["-I", "-c", "import jedi,parso,sys; print(sys.prefix)"], { encoding: "utf8" });
it.runIf(python.status === 0)("follows renamed Python imports in both directions", () => {
  symlinkSync(python.stdout.trim(), join(root, "codenav", "jedi"), "dir");
  const calls = nav("callers", "fn.py:1", "lookup");
  expect(calls.stderr).toBe("");
  expect(calls.stdout).toContain("direct.py:3:");
  expect(calls.stdout).toContain("use.py:3:");
  expect(calls.stdout).not.toContain("other.py");
  expect(nav("def", "use.py:3", "alias").stdout).toContain("fn.py:1:");
});
