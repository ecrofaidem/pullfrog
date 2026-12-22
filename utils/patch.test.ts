import { expect, it } from "vitest";
import { fixDoubleEscapedString } from "./fixDoubleEscapedString.ts";
import { isPullfrog } from "./isPullfrog.ts";
import { parsePatch } from "./patch.ts";

it("keeps coordinates across blank context, no-newline markers and adjacent file headers", () => {
  const patch = ["--- a/src", "+++ b/src", "@@ -8,2 +12,2 @@", "", "-old", "\\ No newline at end of file", "+new", "--- a/next", "+++ b/next", "@@ -1,0 +1 @@", "+next"].join("\n");
  expect(parsePatch(patch).filter(line => line.kind !== "meta" && line.kind !== "hunk")).toEqual([
    { kind: "context", text: "", oldLine: 8, newLine: 12 },
    { kind: "removed", text: "-old", oldLine: 9, newLine: 13 },
    { kind: "added", text: "+new", oldLine: 10, newLine: 13 },
    { kind: "added", text: "+next", oldLine: 1, newLine: 1 },
  ]);
});

it("preserves literal newline escapes inside code examples", () => {
  const code = "Use `split('\\n')` here";
  expect(fixDoubleEscapedString(code)).toBe(code);
  expect(fixDoubleEscapedString("one\\ntwo")).toBe("one\ntwo");
});

it("recognizes the fork's bot on REST and GraphQL", () => {
  expect(isPullfrog("prfrog[bot]")).toBe(true);
  expect(isPullfrog("PRFROG")).toBe(true);
  expect(isPullfrog("prfrog-other[bot]")).toBe(false);
});
