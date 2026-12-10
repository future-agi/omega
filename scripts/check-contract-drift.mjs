/**
 * Contract-drift gate.
 *
 * A versioned protocol string (`.../vN`) declared as an exported constant is a contract identity.
 * When the same identity is declared in more than one file, those files are independent copies of
 * one contract and nothing makes them move together. This gate finds every such group and fails if
 * the copies ever disagree.
 *
 * WHY THIS EXISTS. The recurring defect in these repos is "one side of a contract moves, its
 * sibling does not" — found 15 times by 2026-08-20. The largest instance is structural: in
 * the private product repository, **44 of 46** first-party duplicated protocol constants are a
 * console client and a server module each hard-coding the same schema version, in packages that
 * cannot import each other. The console then validates responses against its OWN copy:
 *
 *     if (!isRecord(value) || value.schemaVersion !== AUTOMATION_SCHEMA_VERSION) return false;
 *
 * Bump the server to `omega-automation/v2` and that returns `false` for every payload. The feature
 * dies silently; `tsc` is happy, because neither side ever sees the other's constant.
 *
 * A type system cannot catch this across a package boundary. A three-line string comparison can.
 *
 * WHAT IT DOES NOT DO. It does not forbid duplication — sometimes two packages genuinely cannot
 * share a module, and a duplicated constant is the pragmatic answer. It insists only that the
 * copies agree, and it prints the groups so the count is visible rather than growing quietly.
 *
 *   node scripts/check-contract-drift.mjs [root]        # gate: exit 1 on disagreement
 *   node scripts/check-contract-drift.mjs [root] --list  # print every duplicated identity
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const ROOT = resolve(args.find((a) => !a.startsWith("--")) ?? resolve(HERE, ".."));

const SKIP = new Set([
  "node_modules", "dist", ".git", ".omega", "coverage", ".turbo", "build", ".next",
  "archive", "comparisons", "trees", "research", ".claude"
]);
const SOURCE = /\.(ts|tsx|mjs|cjs|js)$/;
// `export const NAME = "…/vN"` — optionally typed, optionally wrapped to the next line.
// A real contract constant is SCREAMING_SNAKE with at least one underscore and 3+ characters.
// Single-letter names (`P`, `U`) are minifier output — `rsi/components/source-nonvacuity.mjs`
// embeds minified code SAMPLES as fixtures, and treating those as contracts produced the gate's
// only false positives on first run.
const DECL = /export const ([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\s*(?::[^=]+)?=\s*\n?\s*"([^"]*\/v\d+[^"]*)"/g;

/** @type {Map<string, {file: string, name: string}[]>} */
const byIdentity = new Map();
let scanned = 0;

function walk(dir) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const entry of entries) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) { walk(full); continue; }
    if (!SOURCE.test(entry) || entry.includes(".test.")) continue;
    scanned += 1;
    let text;
    try { text = readFileSync(full, "utf8"); } catch { continue; }
    if (!text.includes("export const")) continue;
    DECL.lastIndex = 0;
    for (let m = DECL.exec(text); m !== null; m = DECL.exec(text)) {
      if (/^https?:\/\/|example\./i.test(m[2])) continue;   // sample URLs, not contracts
      const rel = relative(ROOT, full);
      const list = byIdentity.get(m[2]) ?? [];
      list.push({ file: rel, name: m[1] });
      byIdentity.set(m[2], list);
    }
  }
}

walk(ROOT);

// Group by CONSTANT NAME, then ask whether one name carries two different values. That is the
// disagreement that breaks a running system — the same name meaning two different versions.
/** @type {Map<string, Map<string, string[]>>} */
const byName = new Map();
for (const [identity, sites] of byIdentity) {
  for (const { file, name } of sites) {
    const values = byName.get(name) ?? new Map();
    values.set(identity, [...(values.get(identity) ?? []), file]);
    byName.set(name, values);
  }
}

const conflicts = [...byName].filter(([, values]) => values.size > 1);
const duplicated = [...byIdentity].filter(([, sites]) => new Set(sites.map((s) => s.file)).size > 1);

if (flags.has("--list")) {
  for (const [identity, sites] of duplicated.sort((a, b) => a[0].localeCompare(b[0]))) {
    const names = new Set(sites.map((s) => s.name));
    process.stdout.write(`"${identity}"${names.size > 1 ? "   (different constant names)" : ""}\n`);
    for (const { file, name } of [...new Set(sites.map((s) => JSON.stringify(s)))].map((s) => JSON.parse(s)).sort((a, b) => a.file.localeCompare(b.file))) {
      process.stdout.write(`    ${name.padEnd(52)} ${file}\n`);
    }
  }
  process.stdout.write("\n");
}

process.stdout.write(
  `contract drift: ${scanned} files | ${byIdentity.size} versioned identities | ` +
  `${duplicated.length} declared in >1 file | ${conflicts.length} DISAGREEING\n`
);

if (conflicts.length > 0) {
  process.stdout.write("\nOne constant name, two different versions — a consumer is validating against a version its producer no longer sends:\n\n");
  for (const [name, values] of conflicts) {
    process.stdout.write(`  ${name}\n`);
    for (const [identity, files] of values) {
      process.stdout.write(`      "${identity}"  <- ${files.join(", ")}\n`);
    }
  }
  process.exit(1);
}
process.exit(0);
