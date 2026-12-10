// census-rows.mjs computes the rows packages/core/src/c26-onekey-replay-gate-census.test.ts pins. These
// tests prove that its counting code is the census test's own code (types removed), that it gives the
// census test's own fixture the counts the census test asserts, and that its rewrite of the test file
// changes the `expected` line and nothing else. Run after `pnpm install` (TypeScript comes from
// packages/core): node --test scripts/ci/census-rows.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CENSUS_TEST, censusRows, expectedLine, parseRows, rewriteExpectedLine } from "./census-rows.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ts = createRequire(join(ROOT, "packages/core/package.json"))("typescript");
const CENSUS_TEXT = readFileSync(join(ROOT, CENSUS_TEST), "utf8");
const SCRIPT_TEXT = readFileSync(fileURLToPath(new URL("./census-rows.mjs", import.meta.url)), "utf8");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The text from `start` up to (not including) `end`; each marker must occur exactly once. */
function between(text, start, end, where) {
  for (const marker of [start, end]) {
    assert.equal(text.split(marker).length - 1, 1, `${where} must contain ${JSON.stringify(marker)} exactly once`);
  }
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  assert.ok(from < to, `${where}: ${JSON.stringify(start)} comes before ${JSON.stringify(end)}`);
  return text.slice(from, to);
}

/** JavaScript with TypeScript's types and every comment removed, then every whitespace character. */
function stripped(source) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, removeComments: true },
    reportDiagnostics: false,
  });
  return outputText.replace(/\s+/g, "");
}

/** A tree holding `files` ({ relative path: text }) under a new temporary directory. */
function withTree(files, body) {
  const root = mkdtempSync(join(tmpdir(), "census-rows-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the counting code is the census test's own digest, sourceFiles, parse and inventory, types removed", () => {
  const fromTest = between(CENSUS_TEXT, "const digest =", "function assertRegistered", CENSUS_TEST);
  const fromScript = between(SCRIPT_TEXT, "const digest =", "export function censusRows", "scripts/ci/census-rows.mjs");
  for (const name of ["function sourceFiles(", "function parse(", "function inventory("]) {
    assert.ok(fromTest.includes(name) && fromScript.includes(name), `both texts declare ${name}`);
  }
  assert.equal(stripped(fromScript), stripped(fromTest));
});

test("the census test's own fixture gives the counts the census test asserts, wherever the census reads it", () => {
  const ungated = between(CENSUS_TEXT, "const ungated = `", "`;\n  for (const added of", CENSUS_TEST).slice("const ungated = `".length);
  assert.ok(CENSUS_TEXT.includes("toMatchObject({ catches: 1, sends: 2 })"), "the census test still asserts catches 1, sends 2 for this fixture");
  const types = "export interface ModelProvider { id: string; supports: readonly string[]; generate(request: unknown): Promise<unknown>; }\n";
  const counted = [
    "packages/core/src/__ungated-recovery.ts",
    "packages/core/src/__generated__/ungated.tsx",
    "packages/core/src/nested/ungated.mts",
    "packages/core/src/ungated.spec.ts",
    "packages/core/src/__fixtures__/ungated.ts",
    "packages/agent-harness/src/ungated.ts",
    "packages/new-composite/src/ungated.ts",
  ];
  const files = {
    "packages/core/src/types.ts": types,
    "packages/core/src/ungated.test.ts": ungated,
    "packages/core/src/ungated.test.tsx": ungated,
    "packages/core/src/notes.md": ungated,
    "packages/core/package.json": "{}\n",
    "packages/no-source/package.json": "{}\n",
    "packages/no-source/lib/ungated.ts": ungated,
    ...Object.fromEntries(counted.map((file) => [file, ungated])),
  };
  withTree(files, (root) => {
    const rows = censusRows(root);
    const expected = [...counted, "packages/core/src/types.ts"].sort().map((path) => path === "packages/core/src/types.ts"
      ? { path, sha256: sha256(types), catches: 0, sends: 0 }
      : { path, sha256: sha256(ungated), catches: 1, sends: 2 });
    assert.deepEqual(rows, expected);
    assert.deepEqual(rows.map((row) => Object.keys(row)), rows.map(() => ["path", "sha256", "catches", "sends"]));
  });
});

test("a symlinked source fails closed, as the census test does", (t) => {
  withTree({ "packages/core/src/types.ts": "export {};\n" }, (root) => {
    try {
      symlinkSync(join(root, "packages/core/src/types.ts"), join(root, "packages/core/src/linked.ts"));
    } catch (error) {
      t.skip(`this platform cannot create a symlink here (${error.code})`);
      return;
    }
    assert.throws(() => censusRows(root), /RULE_GAP symlink source packages\/core\/src\/linked\.ts/);
  });
});

test("the rewrite changes only the expected line, in the form the census test file holds today", () => {
  const line = CENSUS_TEXT.split("\n").find((text) => text.startsWith("const expected = "));
  assert.ok(line, "the census test has a `const expected = ` line");
  const committed = parseRows(line.slice("const expected = ".length, -" as const;".length));
  assert.equal(expectedLine(committed), line, "the committed line is compact JSON followed by ` as const;`");
  assert.equal(rewriteExpectedLine(CENSUS_TEXT, committed), CENSUS_TEXT, "rewriting with the committed rows changes no byte");
  const rows = [{ path: "packages/a/src/a.ts", sha256: "0".repeat(64), catches: 1, sends: 0 }];
  const rewritten = rewriteExpectedLine(CENSUS_TEXT, rows);
  const before = CENSUS_TEXT.split("\n");
  const after = rewritten.split("\n");
  assert.equal(after.length, before.length);
  assert.deepEqual(after.flatMap((text, index) => text === before[index] ? [] : [index]), [before.indexOf(line)]);
  assert.equal(after[before.indexOf(line)], 'const expected = [{"path":"packages/a/src/a.ts","sha256":"' + "0".repeat(64) + '","catches":1,"sends":0}] as const;');
});

test("the rewrite refuses a test file without exactly one expected line, and malformed rows are refused", () => {
  assert.throws(() => rewriteExpectedLine("const other = 1;\n", []), /exactly one/);
  assert.throws(() => rewriteExpectedLine("const expected = [] as const;\nconst expected = [] as const;\n", []), /exactly one/);
  assert.equal(rewriteExpectedLine("a\nconst expected = [] as const;\nb\n", []), "a\nconst expected = [] as const;\nb\n");
  assert.throws(() => parseRows("{}"), /JSON array/);
  assert.throws(() => parseRows('[{"path":"a","sha256":"x","catches":0,"sends":0}]'), /row 0/);
  assert.throws(() => parseRows(`[{"sha256":"${"0".repeat(64)}","path":"a","catches":0,"sends":0}]`), /row 0/);
  assert.throws(() => parseRows(`[{"path":"a","sha256":"${"0".repeat(64)}","catches":-1,"sends":0}]`), /row 0/);
  assert.deepEqual(parseRows(`[{"path":"a","sha256":"${"0".repeat(64)}","catches":0,"sends":3}]`), [{ path: "a", sha256: "0".repeat(64), catches: 0, sends: 3 }]);
});
