// Tests for the import merge. Run: node --test scripts/codemods/merge-testing-imports.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { main, mergeTestingImports, shiftIncludeMarkers } from "./merge-testing-imports.mjs";

const lines = (...rows) => `${rows.join("\n")}\n`;

test("merges adjacent value imports from @omega/core/testing into the first statement", () => {
  const before = lines(
    'import { runAgent } from "@omega/core";',
    'import { withReplay } from "@omega/core/testing";',
    'import { replyExchange } from "@omega/core/testing";',
    "",
    "export const x = 1;"
  );
  const { text, lineMap } = mergeTestingImports(before);
  assert.equal(text, lines(
    'import { runAgent } from "@omega/core";',
    'import { replyExchange, withReplay } from "@omega/core/testing";',
    "",
    "export const x = 1;"
  ));
  assert.deepEqual([1, 2, 3, 4, 5].map(lineMap), [1, 2, 2, 3, 4]);
});

test("keeps type-only names type-only: one import type when all are, inline type modifiers when mixed", () => {
  const allTypes = mergeTestingImports(lines(
    'import type { ReplyOptions } from "@omega/core/testing";',
    'import type { ErrorReply, ModelRequestView } from "@omega/core/testing";'
  ));
  assert.equal(allTypes.text, lines('import type { ErrorReply, ModelRequestView, ReplyOptions } from "@omega/core/testing";'));

  const mixed = mergeTestingImports(lines(
    'import type { ModelRequestView } from "@omega/core/testing";',
    'import { lastUserText } from "@omega/core/testing";',
    'import type { ReplyOptions } from "@omega/core/testing";'
  ));
  assert.equal(mixed.text, lines('import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";'));
});

test("merges statements that other lines separate, keeps aliases, drops duplicates, and wraps a long list", () => {
  const { text, lineMap } = mergeTestingImports(lines(
    'import { scriptedModel as model } from "@omega/core/testing";',
    'import { runAgent } from "@omega/core";',
    'import { scriptedModel as model, startFakeOpenAIServer, withCallBudget } from "@omega/core/testing";',
    "run();"
  ));
  assert.equal(text, lines(
    'import { scriptedModel as model, startFakeOpenAIServer, withCallBudget } from "@omega/core/testing";',
    'import { runAgent } from "@omega/core";',
    "run();"
  ));
  assert.deepEqual([1, 2, 3, 4].map(lineMap), [1, 2, 1, 3]);

  const names = ["createReplayFetch", "lastToolOutputs", "lastUserText", "replyExchange", "scriptedModel", "startFakeOpenAIServer"];
  const wrapped = mergeTestingImports(lines(...names.map((name) => `import { ${name} } from "@omega/core/testing";`), "go();"));
  assert.equal(wrapped.text, lines("import {", ...names.map((name, i) => `  ${name}${i < names.length - 1 ? "," : ""}`), '} from "@omega/core/testing";', "go();"));
  assert.equal(wrapped.lineMap(7), 9);
});

test("leaves a file with one statement, a namespace or default import, or a side-effect import alone", () => {
  for (const source of [
    lines('import { a } from "@omega/core/testing";', "a();"),
    lines('import * as testing from "@omega/core/testing";', 'import { a } from "@omega/core/testing";'),
    lines('import "@omega/core/testing";', 'import { a } from "@omega/core/testing";')
  ]) {
    const { text, lineMap } = mergeTestingImports(source);
    assert.equal(text, source);
    assert.equal(lineMap(2), 2);
  }
});

test("shiftIncludeMarkers moves the line range of each marker into the merged file", () => {
  const map = (line) => (line <= 2 ? line : line - 1);
  const page = [
    "<!-- include: examples/docs/a.ts#L1-L5 -->",
    "<!-- include: examples/docs/a.ts#L4-L9 -->",
    "<!-- include: examples/docs/b.ts#L4-L9 -->",
    "<!-- include: examples/docs/a.ts -->"
  ].join("\n");
  assert.equal(shiftIncludeMarkers(page, "examples/docs/a.ts", map), [
    "<!-- include: examples/docs/a.ts#L1-L4 -->",
    "<!-- include: examples/docs/a.ts#L3-L8 -->",
    "<!-- include: examples/docs/b.ts#L4-L9 -->",
    "<!-- include: examples/docs/a.ts -->"
  ].join("\n"));
});

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

test("main is a dry-run check by default and, with --write, merges the files and moves the markers", () => {
  const root = mkdtempSync(path.join(tmpdir(), "merge-testing-imports-"));
  roots.push(root);
  mkdirSync(path.join(root, "examples/docs/x"), { recursive: true });
  mkdirSync(path.join(root, "docs/public-docs"), { recursive: true });
  const file = "examples/docs/x/check.ts";
  writeFileSync(path.join(root, file), lines(
    'import { a } from "@omega/core/testing";',
    'import { b } from "@omega/core/testing";',
    "export function main() {",
    "  return a(b);",
    "}"
  ));
  writeFileSync(path.join(root, "docs/public-docs/page.md"), `<!-- include: ${file}#L3-L5 -->\n`);
  const out = { text: "", write(chunk) { this.text += chunk; } };

  assert.equal(main(["--root", root], out), 1);
  assert.match(out.text, /1 file\(s\) to merge/);
  assert.match(readFileSync(path.join(root, file), "utf8"), /import \{ b \}/);

  assert.equal(main(["--root", root, "--write"], out), 0);
  assert.equal(readFileSync(path.join(root, file), "utf8").split("\n")[0], 'import { a, b } from "@omega/core/testing";');
  assert.equal(readFileSync(path.join(root, "docs/public-docs/page.md"), "utf8"), `<!-- include: ${file}#L2-L4 -->\n`);
  assert.equal(main(["--root", root], out), 0);
});
