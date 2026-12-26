#!/usr/bin/env node
// Standalone 7-suite hyperscale benchmark runner for `@omega/swarm`.
// Usage: node packages/swarm/bench/run-benchmarks.mjs [--json <path>] [--markdown <path>] [--max-nodes <n>]
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const builtEntry = resolve(here, "../dist/benchmarks.js");

if (!existsSync(builtEntry)) {
  console.error(
    'Omega Swarm benchmarks require a build. Run "pnpm --filter @omega/swarm build" first.',
  );
  process.exit(1);
}

const { formatBenchmarkScorecardMarkdown, runHyperscaleBenchmarks } = await import(
  pathToFileURL(builtEntry).href
);

function parseFlag(argv, name) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return undefined;
}

const argv = process.argv.slice(2);
const maxNodesRaw = parseFlag(argv, "--max-nodes");
const maxNodes = maxNodesRaw !== undefined ? Number.parseInt(maxNodesRaw, 10) : 1_000_000;
const jsonOut = parseFlag(argv, "--json");
const mdOut = parseFlag(argv, "--markdown");

if (!Number.isInteger(maxNodes) || maxNodes < 100) {
  console.error(`Invalid --max-nodes value: ${String(maxNodesRaw)}`);
  process.exit(1);
}

const report = await runHyperscaleBenchmarks({ maxNodes });

// Optional real-work proof addendum (if present alongside this runner).
let realWorkProof = null;
const realWorkPath = resolve(here, "real-work-proof.mjs");
if (existsSync(realWorkPath)) {
  const mod = await import(pathToFileURL(realWorkPath).href);
  if (typeof mod.runRealWorkProofSuite === "function") {
    realWorkProof = await mod.runRealWorkProofSuite();
  }
}

const finalReport = realWorkProof !== null ? { ...report, realWorkProof } : report;
let markdown = formatBenchmarkScorecardMarkdown(report);
if (realWorkProof !== null && typeof realWorkProof.markdownSummary === "string") {
  markdown = `${markdown}\n${realWorkProof.markdownSummary}\n`;
}

const jsonText = `${JSON.stringify(
  finalReport,
  (_key, value) => (typeof value === "bigint" ? value.toString() : value),
  2,
)}\n`;

if (jsonOut !== undefined) {
  mkdirSync(dirname(resolve(jsonOut)), { recursive: true });
  writeFileSync(resolve(jsonOut), jsonText, "utf8");
}

if (mdOut !== undefined) {
  mkdirSync(dirname(resolve(mdOut)), { recursive: true });
  writeFileSync(resolve(mdOut), markdown, "utf8");
}

process.stdout.write(markdown);
