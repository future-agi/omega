#!/usr/bin/env node
// The rows packages/core/src/c26-onekey-replay-gate-census.test.ts pins in its `expected` array (line 15
// of that file), computed from the tree so that nobody writes them by hand. regenerate-pins.yml runs it
// on a dispatched ref and uploads the result as a patch.
//
// One row per non-test packages/*/src/**/*.{ts,tsx,mts} file, in the test's sorted order:
// { path, sha256 of the file's text, catches (catch clauses and `.catch(` calls), sends (calls whose
// callee text matches the test's regex) }.
//
// Equivalence with the test: `digest`, `sourceFiles`, `parse` and `inventory` below are the test's own
// declarations (lines 18-62 there) with the TypeScript type annotations removed and nothing else changed.
// census-rows.test.mjs strips the types from both texts with the TypeScript compiler and compares them,
// so a change to one side without the other fails that test. TypeScript is loaded from packages/core,
// the package the census test runs in, so both parse with the same compiler release (the repository
// root pins an older major).
//
//   node scripts/ci/census-rows.mjs
//       print the rows as JSON, on one line, exactly as the test's `expected` array holds them
//   node scripts/ci/census-rows.mjs --rewritten-test <rows.json>
//       print the census test file with only its `const expected = [...] as const;` line replaced by
//       the rows in <rows.json> (the output of the first form)
//
// Both forms only read the tree and write to stdout; the caller decides where the output goes.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CENSUS_TEST = "packages/core/src/c26-onekey-replay-gate-census.test.ts";
export const ROW_KEYS = ["path", "sha256", "catches", "sends"];
const EXPECTED_LINE = /^const expected = \[.*\] as const;$/;
const USAGE = "usage: node scripts/ci/census-rows.mjs [--rewritten-test <rows.json>]\n";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const ts = createRequire(join(repositoryRoot, "packages/core/package.json"))("typescript");

const digest = (text) => createHash("sha256").update(text).digest("hex");
function sourceFiles(root) {
  const found = [];
  function visit(dir, relative) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = relative + "/" + entry.name;
      // Never silently omit a symlinked file/directory or unreadable source tree.
      if (entry.isSymbolicLink()) throw new Error("RULE_GAP symlink source " + path);
      if (entry.isDirectory()) visit(join(dir, entry.name), path);
      else if (entry.isFile() && /\.(?:ts|tsx|mts)$/.test(entry.name) && !/\.test\.(?:ts|tsx|mts)$/.test(entry.name)) found.push(path);
    }
  }
  const packages = join(root, "packages");
  for (const entry of readdirSync(packages, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("RULE_GAP symlink package " + entry.name);
    if (!entry.isDirectory()) continue;
    const src = join(packages, entry.name, "src");
    let stat;
    try { stat = lstatSync(src); }
    catch (error) {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("RULE_GAP source root " + entry.name);
    visit(src, "packages/" + entry.name + "/src");
  }
  return found.sort();
}
function parse(p, root = repositoryRoot) {
  return ts.createSourceFile(p, readFileSync(join(root, p), "utf8"), ts.ScriptTarget.Latest, true,
    p.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}
function inventory(root) {
  return sourceFiles(root).map((path) => {
    const sf = parse(path, root); let catches = 0, sends = 0;
    function visit(n) {
      const call = ts.isCallExpression(n) ? n.expression.getText(sf) : "";
      if (ts.isCatchClause(n) || (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "catch")) catches++;
      if (ts.isCallExpression(n) && /(?:^|\.)(?:generate|stream|retry|resend|recovery|askInWords|generateModelResponse|refitAfterRejection|innerStream|fast|slow|invoke)$/.test(call)) sends++;
      ts.forEachChild(n, visit);
    }
    visit(sf); return { path, sha256: digest(sf.text), catches, sends };
  });
}

/** The census rows of the tree at `root` (the repository by default), in the test's order. */
export function censusRows(root = repositoryRoot) {
  return inventory(root);
}

/** The census test's `expected` line for `rows`: compact JSON, as the test compares it. */
export function expectedLine(rows) {
  return "const expected = " + JSON.stringify(rows) + " as const;";
}

/** `text` (the census test file) with its one `const expected = [...] as const;` line replaced; no other byte changes. */
export function rewriteExpectedLine(text, rows) {
  const lines = text.split("\n");
  const at = [];
  lines.forEach((line, index) => { if (EXPECTED_LINE.test(line)) at.push(index); });
  if (at.length !== 1) throw new Error(`${CENSUS_TEST} must hold exactly one "const expected = [...] as const;" line; found ${at.length}`);
  lines[at[0]] = expectedLine(rows);
  return lines.join("\n");
}

/** Rows read back from the JSON this script printed; refuses anything else. */
export function parseRows(text) {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error("census rows must be a JSON array");
  rows.forEach((row, index) => {
    const valid = row !== null && typeof row === "object" && !Array.isArray(row)
      && Object.keys(row).join(",") === ROW_KEYS.join(",")
      && typeof row.path === "string" && /^[0-9a-f]{64}$/.test(row.sha256)
      && Number.isInteger(row.catches) && row.catches >= 0 && Number.isInteger(row.sends) && row.sends >= 0;
    if (!valid) throw new Error(`census row ${index} is not { path, sha256, catches, sends }`);
  });
  return rows;
}

function main(argv) {
  if (argv.length === 0) {
    process.stdout.write(JSON.stringify(censusRows()) + "\n");
    return 0;
  }
  if (argv.length === 2 && argv[0] === "--rewritten-test") {
    const rows = parseRows(readFileSync(resolve(argv[1]), "utf8"));
    process.stdout.write(rewriteExpectedLine(readFileSync(join(repositoryRoot, CENSUS_TEST), "utf8"), rows));
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
