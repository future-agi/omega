#!/usr/bin/env node
// Standalone 9-suite hyperscale benchmark + zero-mock real-work/chaos runner for `@omega/swarm`.
// Usage: node packages/swarm/bench/run-benchmarks.mjs [--json <path>] [--markdown <path>] [--max-nodes <n>]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const builtBenchEntry = resolve(here, "../dist/benchmarks.js");
const builtIndexEntry = resolve(here, "../dist/index.js");

if (!existsSync(builtBenchEntry)) {
  console.error(
    'Omega Swarm benchmarks require a build. Run "pnpm --filter @omega/swarm build" first.',
  );
  process.exit(1);
}

const { formatBenchmarkScorecardMarkdown, runHyperscaleBenchmarks } = await import(
  pathToFileURL(builtBenchEntry).href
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

// Suite #8: Zero-mock real-work E2E proof addendum.
let realWorkProof = null;
const realWorkPath = resolve(here, "real-work-proof.mjs");
if (existsSync(realWorkPath)) {
  const mod = await import(pathToFileURL(realWorkPath).href);
  if (typeof mod.runRealWorkProofSuite === "function") {
    realWorkProof = await mod.runRealWorkProofSuite();
  }
}

// Suite #9A: Zero-mock adversarial chaos, SIGKILL failover, 5-attack security & budget fuzzing.
let adversarialChaosProof = null;
const adversarialPath = resolve(here, "adversarial-proof.mjs");
if (existsSync(adversarialPath)) {
  const advMod = await import(pathToFileURL(adversarialPath).href);
  if (typeof advMod.runAdversarialChaosProof === "function") {
    adversarialChaosProof = await advMod.runAdversarialChaosProof();
  }
}

// Suite #9B: Inventions #6 (Cross-Repo 3-Repo Git SAGA + Rollback) & #7 (3-Cluster Live Federation).
let phase2InventionsProof = null;
if (existsSync(builtIndexEntry)) {
  const idxMod = await import(pathToFileURL(builtIndexEntry).href);
  if (typeof idxMod.runCrossRepoAndFederationProof === "function") {
    phase2InventionsProof = await idxMod.runCrossRepoAndFederationProof();
  }
}

const suite9AllPassed =
  (adversarialChaosProof === null || adversarialChaosProof.allPassed === true) &&
  (phase2InventionsProof === null || phase2InventionsProof.allPassed === true);

const combinedPayload = {
  ...report,
  ...(realWorkProof !== null ? { realWorkProof } : {}),
  ...(adversarialChaosProof !== null || phase2InventionsProof !== null
    ? {
        suite9Phase2Proof: {
          allPassed: suite9AllPassed,
          adversarialChaosProof,
          phase2InventionsProof,
        },
      }
    : {}),
};

const overallReceiptSha256 = createHash("sha256")
  .update(
    JSON.stringify(combinedPayload, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    "utf8",
  )
  .digest("hex");

const finalReport = {
  ...combinedPayload,
  overallReceiptSha256,
};

let markdown = formatBenchmarkScorecardMarkdown(report);
if (realWorkProof !== null && typeof realWorkProof.markdownSummary === "string") {
  markdown = `${markdown}\n${realWorkProof.markdownSummary}\n`;
}
if (adversarialChaosProof !== null && typeof adversarialChaosProof.markdownSummary === "string") {
  markdown = `${markdown}\n${adversarialChaosProof.markdownSummary}\n`;
}
if (phase2InventionsProof !== null) {
  const saga = phase2InventionsProof.crossRepoSaga;
  const fed = phase2InventionsProof.federation;
  const sagaPassed =
    saga.greenSagaOutcome === "committed" &&
    saga.greenMerkleVerified &&
    saga.rollbackSagaOutcome === "rolled-back" &&
    saga.mainHeadsPreservedAfterRollback;
  const fedPassed =
    fed.unauthorizedRejected401 &&
    fed.forbiddenEscalationRejected403 &&
    fed.failoverAfterPeerCrashSucceeded &&
    fed.globalHaltPropagatedAllLive;
  const sagaEv =
    `\`${saga.reposCount}\` real git repos (\`${saga.greenWaveCount}\` waves), ` +
    `Merkle=\`${String(saga.greenMerkleVerified)}\` ` +
    `(\`${String(saga.greenMerkleRoot).slice(0, 12)}\`), ` +
    `auto-rollback=\`${saga.rollbackSagaOutcome}\``;
  const fedEv =
    `\`${fed.clustersBooted}\` live HTTP clusters (\`${fed.aggregatedNodes}\` nodes), ` +
    `401/403=\`${String(fed.unauthorizedRejected401 && fed.forbiddenEscalationRejected403)}\`, ` +
    `failover=\`${String(fed.failoverAfterPeerCrashSucceeded)}\`, ` +
    `halt=\`${String(fed.globalHaltPropagatedAllLive)}\``;
  const p2Lines = [
    "### Suite #9B: Inventions #6 (Cross-Repo Atomic SAGA) & #7 (Live 3-Cluster HTTP Federation)",
    "",
    "| Phase-2 Invention Proof | Verified Live Evidence | Duration | Verdict |",
    "| --- | --- | ---: | --- |",
    `| Invention #6: 3-Repo Git SAGA + Rollback | ${sagaEv} | ${saga.durationMs} ms | ${sagaPassed ? "PASS" : "FAIL"} |`,
    `| Invention #7: 3-Cluster HTTP Federation | ${fedEv} | ${fed.durationMs} ms | ${fedPassed ? "PASS" : "FAIL"} |`,
    "",
    `Unified 9-Suite Receipt SHA-256: \`${overallReceiptSha256}\``,
  ].join("\n");
  markdown = `${markdown}\n${p2Lines}\n`;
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

if (realWorkProof !== null && realWorkProof.allPassed !== true) {
  process.exit(1);
}
if (!suite9AllPassed) {
  process.exit(1);
}
