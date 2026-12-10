/**
 * Quarantine campaign rows that were produced in a known-broken environment.
 *
 * A result recorded while a required dependency was missing is not a result. It is an environment
 * defect wearing a task's name, and because `campaign.accepted` is true, `select-batch
 * --skip-attempted` will never offer that task again — the failure is baked into every later total.
 *
 * THE TRAP THIS EXISTS TO AVOID. There are **two** result files:
 *
 *     runs/result.json            the public copy
 *     runs/.private/result.json   the copy `reusableResults()` actually prefers
 *
 * Editing only the public one looks like it worked and does nothing: the next shard reads the
 * private copy, finds the rows still durable, and carries them forward verbatim into the rewritten
 * public file. Measured 2026-08-21 — 21 rows quarantined from the public copy reappeared in full on
 * the very next shard. Both copies, or neither.
 *
 *   node quarantine-rows.mjs <runsDir> --ids a,b,c --why "…"     # explicit ids
 *   node quarantine-rows.mjs <runsDir> --family browsecomp,webarena --failed-only --why "…"
 *   node quarantine-rows.mjs <runsDir> … --dry-run
 *
 * Rows are MOVED to `runs/quarantined-<stamp>.json` with the reason attached, never deleted, so the
 * evidence survives review.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(`--${name}`);

const runsDir = resolve(argv.find((a) => !a.startsWith("--")) ?? "runs");
const ids = new Set((flag("ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const families = new Set((flag("family") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const failedOnly = has("failed-only");
const why = flag("why") ?? "produced in a known-broken environment";
const stamp = flag("stamp") ?? "quarantine";
const dryRun = has("dry-run");

if (ids.size === 0 && families.size === 0) {
  process.stderr.write("nothing selected: pass --ids or --family\n");
  process.exit(2);
}

// BOTH copies. The private one is the authority; the public one is what humans read.
const targets = [join(runsDir, ".private", "result.json"), join(runsDir, "result.json")]
  .filter((p) => existsSync(p));

if (targets.length === 0) {
  process.stderr.write(`no result.json under ${runsDir}\n`);
  process.exit(2);
}

const selects = (row) => {
  if (ids.size > 0 && ids.has(String(row?.id))) return true;
  if (families.size > 0 && families.has(String(row?.family))) {
    return !failedOnly || row?.summary?.taskOk !== true;
  }
  return false;
};

const moved = [];
for (const target of targets) {
  const doc = JSON.parse(readFileSync(target, "utf8"));
  const rows = Array.isArray(doc.results) ? doc.results : [];
  const keep = [];
  for (const row of rows) {
    if (!selects(row)) { keep.push(row); continue; }
    moved.push({
      ...row,
      quarantine: { kind: "omega-tui-campaign-quarantine/v1", at: stamp, why, from: target },
    });
  }
  process.stdout.write(`${target}: ${rows.length} -> ${keep.length} (${rows.length - keep.length} quarantined)\n`);
  if (dryRun) continue;
  // Back the file up before rewriting; an accounting change must be reversible.
  const backup = `${target}.pre-${stamp}.json`;
  if (!existsSync(backup)) renameSync(target, backup);
  writeFileSync(target, `${JSON.stringify({ ...doc, results: keep }, null, 2)}\n`);
}

if (!dryRun) {
  const out = join(runsDir, `quarantined-${stamp}.json`);
  const prior = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")).rows ?? [] : [];
  writeFileSync(out, `${JSON.stringify({ protocol: "omega-tui-campaign-quarantine/v1", why, rows: [...prior, ...moved] }, null, 2)}\n`);
  process.stdout.write(`\nmoved ${moved.length} row-copies to ${out}\n`);
}
