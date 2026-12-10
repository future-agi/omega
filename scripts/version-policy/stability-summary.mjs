#!/usr/bin/env node
/**
 * How much of each shipped entry point each tier covers, after floors (lib/stability.mjs).
 *
 *   node scripts/version-policy/stability-summary.mjs [--totals] [--json <file>]
 *
 * `--totals` prints only the tiers of the entry points and the totals, which the versioning page
 * shows as checked output.
 *
 * Reads the committed `api-reports/` and `release/export-stability.json`, and prints, per report,
 * how many exported names it has and how many of its declarations are stable, evolving or
 * experimental once the floors from stable and evolving entries are applied. The versioning page
 * quotes the totals; this script is how they are recomputed.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { exportedNames, parseReport } from "./lib/api-report-model.mjs";
import { REPO_ROOT, STABILITY_FILE, readJson, reportPath, stabilityEntries } from "./lib/policy.mjs";
import { computeFloors, itemTier, reportKey } from "./lib/stability.mjs";

export function stabilitySummary(root = REPO_ROOT) {
  const stability = readJson(root, STABILITY_FILE);
  const reports = new Map();
  for (const record of stabilityEntries(stability).values()) {
    const file = reportPath(record.package, record.entry);
    const full = path.join(root, file);
    reports.set(reportKey(record.package, record.entry), { ...record, file, report: existsSync(full) ? parseReport(readFileSync(full, "utf8")) : null });
  }
  const floors = computeFloors(reports);
  const rows = [];
  const totals = { exported: { stable: 0, evolving: 0, experimental: 0 }, declarations: { stable: 0, evolving: 0, experimental: 0 } };
  for (const [key, record] of reports) {
    if (!record.report) {
      rows.push({ package: record.package, entry: record.entry, tier: record.tier, missingReport: record.file });
      continue;
    }
    const exported = exportedNames(record.report);
    const counts = { stable: 0, evolving: 0, experimental: 0 };
    const exportedCounts = { stable: 0, evolving: 0, experimental: 0 };
    for (const name of record.report.declarations.keys()) counts[itemTier(record.tier, floors.get(key), name)] += 1;
    for (const name of exported) exportedCounts[itemTier(record.tier, floors.get(key), name)] += 1;
    for (const tier of Object.keys(counts)) {
      totals.declarations[tier] += counts[tier];
      totals.exported[tier] += exportedCounts[tier];
    }
    rows.push({ package: record.package, entry: record.entry, tier: record.tier, exported: exported.size, exportedByTier: exportedCounts, declarationsByTier: counts });
  }
  return { rows, totals };
}

function main() {
  const { values } = parseArgs({ options: { json: { type: "string" }, root: { type: "string" }, totals: { type: "boolean", default: false } } });
  const summary = stabilitySummary(values.root ? path.resolve(values.root) : REPO_ROOT);
  if (values.json) writeFileSync(values.json, `${JSON.stringify(summary, null, 2)}\n`);
  if (values.totals) {
    const byTier = (tier) => summary.rows.filter((row) => row.tier === tier);
    const spec = (row) => (row.entry === "." ? row.package : `${row.package}/${row.entry.slice(2)}`);
    process.stdout.write(`stable entry points: ${byTier("stable").map(spec).join(", ")}\n`);
    process.stdout.write(`evolving entry points: ${byTier("evolving").map(spec).join(", ")}\n`);
    process.stdout.write(`experimental entry points: ${byTier("experimental").length}\n`);
    const core = summary.rows.find((row) => row.package === "@omega/core" && row.entry === ".");
    if (core?.exportedByTier) process.stdout.write(`@omega/core exports ${core.exported} names; ${core.exportedByTier.stable} of them are stable through the SDK\n`);
    const { exported } = summary.totals;
    process.stdout.write(`exported names in all reports: ${exported.stable} stable, ${exported.evolving} evolving, ${exported.experimental} experimental\n`);
    return;
  }
  for (const row of summary.rows) {
    if (row.missingReport) {
      process.stdout.write(`${row.package} ${row.entry}: no report at ${row.missingReport}\n`);
      continue;
    }
    if (row.exportedByTier.stable === 0 && row.tier !== "stable") continue;
    process.stdout.write(`${row.package} ${row.entry} (${row.tier}): ${row.exported} exported names, ${row.exportedByTier.stable} stable\n`);
  }
  const { exported, declarations } = summary.totals;
  process.stdout.write(`exported names by tier: ${exported.stable} stable, ${exported.evolving} evolving, ${exported.experimental} experimental\n`);
  process.stdout.write(`declarations by tier (forgotten exports included): ${declarations.stable} stable, ${declarations.evolving} evolving, ${declarations.experimental} experimental\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
