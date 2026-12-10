#!/usr/bin/env node
/**
 * Keep `release/export-stability.json` true (E17: "the stability tier of every public package
 * export").
 *
 *   node scripts/version-policy/check-export-stability.mjs [--json <file>]
 *
 * Fails when:
 *   - an entry point with types in a shipped library's `package.json` `exports` has no tier, or the
 *     file lists an entry point the package no longer exports;
 *   - `release/distribution.json` exists and its `ship.libraries` is not the set of packages here;
 *   - a ready docs page teaches an entry point (imports it in a fence or in a file it includes) that
 *     is `experimental`: a page may not build on something with no promise without saying so, and
 *     the fix is either a higher tier or `docsAllowed: true` with the page marking it experimental.
 * Prints the tier counts and, per entry point, how many ready pages teach it.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, STABILITY_FILE, readJson, readJsonIfPresent, specifierOf, typedEntries, validateStabilityShape } from "./lib/policy.mjs";

const DOCS_ROOT = "docs/public-docs";
const IMPORT = /from\s+["'](@omega\/[a-z0-9-]+(?:\/[a-z0-9./-]+)?)["']/g;

function markdownFiles(directory, out = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) markdownFiles(full, out);
    else if (entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

/** Map specifier -> Set of ready pages that import it, directly or through an `include:` file. */
export function docsUsage(root) {
  const usage = new Map();
  const docs = path.join(root, DOCS_ROOT);
  if (!existsSync(docs)) return usage;
  for (const page of markdownFiles(docs)) {
    const text = readFileSync(page, "utf8");
    if (!/<!--\s*page:[^>]*status=ready/.test(text.split("\n")[1] ?? "")) continue;
    const relative = path.relative(root, page).split(path.sep).join("/");
    const sources = [text];
    for (const match of text.matchAll(/<!--\s*include:\s*([^#\s]+)/g)) {
      const included = path.join(root, match[1]);
      if (existsSync(included)) sources.push(readFileSync(included, "utf8"));
    }
    for (const source of sources) {
      for (const match of source.matchAll(IMPORT)) {
        if (!usage.has(match[1])) usage.set(match[1], new Set());
        usage.get(match[1]).add(relative);
      }
    }
  }
  return usage;
}

export { specifierOf };

export function checkExportStability(root = REPO_ROOT) {
  const problems = [];
  const config = readJson(root, STABILITY_FILE);
  problems.push(...validateStabilityShape(config));
  if (problems.length) return { problems, counts: {}, rows: [] };

  const distribution = readJsonIfPresent(root, DISTRIBUTION_FILE);
  if (distribution) {
    const shipped = [...(distribution.ship?.libraries ?? [])].sort();
    // The CLI is listed separately in ship.cli, even when its source exports have tiers.
    const tiered = Object.keys(config.packages).filter((name) => name !== distribution.ship?.cli).sort();
    if (JSON.stringify(shipped) !== JSON.stringify(tiered)) {
      problems.push(`${DISTRIBUTION_FILE} ships ${shipped.join(", ") || "nothing"}, but ${STABILITY_FILE} tiers ${tiered.join(", ")}; they must name the same libraries`);
    }
    if (config.cli?.package && distribution.ship?.cli && distribution.ship.cli !== config.cli.package) {
      problems.push(`${DISTRIBUTION_FILE} ships the CLI as ${distribution.ship.cli}, ${STABILITY_FILE} names ${config.cli.package}`);
    }
  }

  const usage = docsUsage(root);
  const counts = { stable: 0, evolving: 0, experimental: 0 };
  const rows = [];
  for (const [packageName, definition] of Object.entries(config.packages)) {
    let exported;
    try {
      exported = typedEntries(root, packageName);
    } catch (error) {
      problems.push(error.message);
      continue;
    }
    const exportedEntries = new Set(exported.map(({ entry }) => entry));
    for (const entry of exportedEntries) {
      if (!definition.entries[entry]) problems.push(`${packageName} exports ${entry} with types, and ${STABILITY_FILE} gives it no tier`);
    }
    for (const [entry, record] of Object.entries(definition.entries)) {
      if (!exportedEntries.has(entry)) {
        problems.push(`${STABILITY_FILE} tiers ${packageName} ${entry}, which the package no longer exports with types`);
        continue;
      }
      counts[record.tier] += 1;
      const pages = [...(usage.get(specifierOf(packageName, entry)) ?? [])].sort();
      rows.push({ package: packageName, entry, tier: record.tier, docsPages: pages.length });
      if (record.tier === "experimental" && pages.length > 0 && record.docsAllowed !== true) {
        problems.push(`${specifierOf(packageName, entry)} is experimental, and ${pages.length} ready docs page(s) teach it (${pages.slice(0, 3).join(", ")}${pages.length > 3 ? ", ..." : ""}); raise its tier or set "docsAllowed": true once those pages mark it experimental`);
      }
    }
  }
  return { problems, counts, rows };
}

function main() {
  const { values } = parseArgs({ options: { json: { type: "string" }, root: { type: "string" } } });
  const root = values.root ? path.resolve(values.root) : REPO_ROOT;
  const result = checkExportStability(root);
  if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
  for (const problem of result.problems) process.stdout.write(`FAIL ${problem}\n`);
  const total = result.rows.length;
  process.stdout.write(`export-stability: ${total} entry points (${result.counts.stable ?? 0} stable, ${result.counts.evolving ?? 0} evolving, ${result.counts.experimental ?? 0} experimental), ${result.problems.length} problem(s)\n`);
  if (result.problems.length) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
