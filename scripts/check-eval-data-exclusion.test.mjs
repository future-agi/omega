// Guard for the public cut of evaluation data. The release gate refuses the paths in REFUSED_PUBLIC_PATHS.
// A tree without these files must build and test: tracked files cannot read refused data or import refused tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The public cut excludes upstream evaluation data and recordings, not scorer implementations.
export const REFUSED_PUBLIC_PATHS = Object.freeze([
  "packages/memory/src/eval/testdata/locomo-official-golden.json",
  "docs/programs/memory-eval/probes/cognee-recorded/locomo-conv0-9.CHUNKS.jsonl",
  "docs/programs/memory-eval/probes/cognee-recorded/locomo-conv0-9.CHUNKS_LEXICAL.jsonl",
  "docs/programs/memory-eval/LME-REPRO-2026-07-29.md",
]);
const syntheticPaths = new Set([
  "packages/memory/src/eval/dataset-longmemeval.test.ts", // fi-security dcf8db68 (synthetic/own tests)
  "packages/memory/src/eval/metrics-paired-locomo.test.ts", // fi-security dcf8db68 (synthetic/own tests)
  "packages/memory/src/eval/testdata/preference-conflict-gold.json", // fi-security dcf8db68 (synthetic/own tests)
  "packages/memory/src/eval/testdata/supersession-gold.json", // fi-security dcf8db68 (synthetic/own tests)
]);
const reviewedNames = new Set([...syntheticPaths].map((path) => basename(path)));
function isRetired(path) {
  if (syntheticPaths.has(path)) return false;
  if (path.startsWith("packages/memory/src/eval/testdata/")) {
    return path !== "packages/memory/src/eval/testdata/scorer-golden-synthetic.json";
  }
  const name = basename(path);
  return REFUSED_PUBLIC_PATHS.includes(path) || reviewedNames.has(name) ||
    /locomo-conv|^LME-REPRO-/iu.test(name) ||
    /(?:locomo|longmemeval).*\.(?:jsonl?|csv|parquet|txt)$/iu.test(path);
}

const GUARD_FILE = "scripts/check-eval-data-exclusion.test.mjs";
const SCANNED = /\.(?:ts|mts|mjs|js|py|json|sh|yml|yaml)$/u;
const isComment = (line) => /^\s*(?:\/\/|\/\*|\*|#)/u.test(line);
// Report executable references to excluded data by basename.
export function findRefusedPathReaders(files) {
  const found = [];
  const names = REFUSED_PUBLIC_PATHS.map((path) => basename(path));
  for (const [file, text] of files) {
    if (file === GUARD_FILE) continue;
    for (const [index, line] of text.split("\n").entries()) {
      if (isComment(line)) continue;
      if (names.some((name) => line.includes(name))) found.push(`${file}:${index + 1}`);
    }
  }
  return found;
}

const tracked = () => execFileSync("git", ["ls-files", "-z"], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
const root = fileURLToPath(new URL("..", import.meta.url));

test(".gitattributes carries no export-ignore attribute: the public cut deletes the paths instead", () => {
  const lines = readFileSync(`${root}.gitattributes`, "utf8").split("\n").filter((line) => !line.trim().startsWith("#"));
  assert.deepEqual(lines.filter((line) => /\bexport-ignore\b/u.test(line)), []);
});

test("the reviewed exceptions match exact paths, not basenames or neighboring fixtures", () => {
  assert.equal(syntheticPaths.size, 4);
  for (const path of syntheticPaths) {
    assert.equal(isRetired(path), false);
    assert.equal(isRetired(`elsewhere/${basename(path)}`), true);
  }
  assert.equal(isRetired("packages/memory/src/eval/testdata/locomo-x.json"), true);
});

test("a fixture that reads excluded data outside a comment is found", () => {
  const files = new Map([
    ["src/a.ts", 'import { readFileSync } from "node:fs";\nreadFileSync(new URL("../testdata/locomo-official-golden.json", import.meta.url));'],
    ["src/b.ts", '// locomo-official-golden.json appears in a comment\nexport const x = 1;'],
  ]);
  assert.deepEqual(findRefusedPathReaders(files), ["src/a.ts:2"]);
});

test("a reader can use the reviewed synthetic data", () => {
  const files = new Map([["src/a.ts", 'readFileSync(new URL("./testdata/supersession-gold.json", import.meta.url));']]);
  assert.deepEqual(findRefusedPathReaders(files), []);
});

test("retired path families cover renamed recordings and reports outside their original directories", () => {
  assert.equal(isRetired("fixtures/alternate-locomo-conv-sample.txt"), true);
  assert.equal(isRetired("LME-REPRO-sample.md"), true);
  assert.equal(isRetired("fixtures/dataset-locomo.ts"), false);
});

test("no tracked file reads a refused path", () => {
  const files = new Map();
  for (const file of tracked()) {
    if (isRetired(file) || (syntheticPaths.has(file) && file.endsWith(".json")) || file === GUARD_FILE || !SCANNED.test(file)) continue;
    try { files.set(file, readFileSync(`${root}${file}`, "utf8")); } catch { /* a tracked path deleted in the working tree */ }
  }
  assert.deepEqual(findRefusedPathReaders(files), []);
});

test("retired benchmark files are absent from the index", () => {
  assert.deepEqual(tracked().filter(isRetired), []);
});
