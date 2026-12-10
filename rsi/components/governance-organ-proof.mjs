#!/usr/bin/env node
// governance-organ-proof - no-spend runtime probes for governance/self-modification organs.
//
// This component executes the real exported organ functions on throwaway state
// and returns append-only audit rows. It does not decide benchmark success and it
// does not promote source. Its only job is to prove that the governance organs
// are callable and reality-gated outside their isolated unit tests.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { selectionFromLedger, POPULATION_SELECTION_PROTOCOL } from "./population-selection.mjs";
import { selectCompoundableTools, TOOL_COMPOUNDING_PROTOCOL } from "./tool-compounding.mjs";
import { reliabilityScore, shouldRepair } from "./tool-lifecycle.mjs";
import { buildToolLifecycleRepairWitness } from "./tool-forge-runtime-witness.mjs";
import { safeModify } from "./safe-modify.mjs";
import { repairOrgan } from "./repair-organ.mjs";
import { pruneOrgan } from "./prune-organ.mjs";
import { forgeOrgan, createMemoryLibrary } from "./organ-forge.mjs";
import { verifyByExecution } from "./verify-by-execution.mjs";
import {
  runPairedSocietyMutationEvaluation,
  SOCIETY_MUTATION_EVALUATOR_PROTOCOL,
} from "./society-mutation-evaluator.mjs";

export const GOVERNANCE_ORGAN_PROOF_PROTOCOL = "omega-governance-organ-proof/v0";
export const SAFE_MODIFY_PROOF_PROTOCOL = "omega-safe-modify/v0";
export const REPAIR_ORGAN_PROOF_PROTOCOL = "omega-repair-organ/v0";
export const PRUNE_ORGAN_PROOF_PROTOCOL = "omega-prune-organ/v0";

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function diffFor(path, from, to) {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,1 +1,1 @@",
    `-${from}`,
    `+${to}`,
  ].join("\n");
}

function nowIso() {
  return new Date().toISOString();
}

function provePopulationSelection(ts = nowIso()) {
  const selection = selectionFromLedger({
    ledgerRows: [
      { benchmark: "tb2", task: "heldout-a", sourceCommit: "champ", solved: false, oracle: "fail", fresh: true, recalled: false },
      { benchmark: "tb2", task: "heldout-a", sourceCommit: "cand", solved: true, oracle: "pass", fresh: true, recalled: false },
    ],
    championCommit: "champ",
    candidateCommit: "cand",
  });
  return {
    ts,
    kind: "population-selection",
    protocol: POPULATION_SELECTION_PROTOCOL,
    proofProtocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
    benchmark: "matrix",
    task: "governance-organ-proof",
    promote: selection.promote === true,
    verdict: selection.verdict,
    pairedTasks: selection.pairedTasks,
    newSolves: selection.newSolves || [],
    regressions: selection.regressions || [],
    reason: selection.reason,
  };
}

function proveToolCompounding(ts = nowIso()) {
  const store = [
    { name: "find_connected_components_2d", capability: "grid components" },
    { name: "solve_and_verify_446ef5d2", capability: "solve ARC task 446ef5d2" },
  ];
  const health = {
    find_connected_components_2d: { calls: 4, errorCalls: 0, emptyCalls: 0 },
    solve_and_verify_446ef5d2: { calls: 4, errorCalls: 0, emptyCalls: 0 },
  };
  const selection = selectCompoundableTools(store, health);
  return {
    ts,
    kind: "tool-compounding",
    protocol: TOOL_COMPOUNDING_PROTOCOL,
    proofProtocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
    benchmark: "matrix",
    task: "governance-organ-proof",
    keptNames: selection.keptNames,
    dropped: selection.drop,
    compoundable: selection.keptNames.length,
    droppedCount: selection.drop.length,
  };
}

function proveToolLifecycleRepair(ts = nowIso()) {
  const tools = [
    { name: "healthy_parser", successes: 8, failures: 0 },
    { name: "broken_parser", successes: 0, failures: 3, lastError: "schema mismatch" },
  ];
  const floor = 0.5;
  const minFailures = 2;
  const repairCandidates = tools
    .filter((tool) => {
      const verdict = shouldRepair(tool, { floor, minFailures });
      return verdict && verdict.repair;
    })
    .map((tool) => ({ name: tool.name, reliability: reliabilityScore(tool) }));
  return buildToolLifecycleRepairWitness({
    ts,
    benchmark: "matrix",
    task: "governance-organ-proof",
    source: "governance-organ-proof",
    scannedCount: tools.length,
    repairCandidates: repairCandidates.map((tool) => tool.name),
    floor,
    minFailures,
  });
}

async function proveOrganForgeAdmission(ts = nowIso()) {
  const canary = {
    positives: [
      { name: "in-set: 42", input: 42 },
      { name: "in-set: 7", input: 7 },
    ],
    negatives: [
      { name: "out-of-set: 99", input: 99 },
      { name: "out-of-set: -1", input: -1 },
    ],
  };
  const verifier = async (organModule, c) => {
    const oracle = {
      kind: "program",
      id: "governance-organ-forge-canary",
      run: async (cand) => (await cand.run(c.input)) === true,
      spec: true,
    };
    return verifyByExecution(c, organModule, oracle);
  };
  const honestAuthor = async () => ({
    name: "small_set_membership",
    source:
      "// governance proof forged organ\n" +
      "export function run(x){ if (x === 42 || x === 7) return true; return false; }\n",
    module: { run: (x) => x === 42 || x === 7 },
  });
  const rubberStampAuthor = async () => ({
    name: "always_true",
    source: "export function run(x){ if (x !== undefined) return true; return true; }\n",
    module: { run: () => true },
  });
  const library = createMemoryLibrary();
  const admitted = await forgeOrgan({
    gap: "governance proof small set membership classifier",
    authorOrgan: honestAuthor,
    canaryBattery: canary,
    verifier,
    library,
  });
  const rejected = await forgeOrgan({
    gap: "governance proof rubber stamp classifier",
    authorOrgan: rubberStampAuthor,
    canaryBattery: canary,
    verifier,
    library,
  });
  return {
    ts,
    kind: "organ-forge-admission",
    protocol: "omega-organ-forge-admission-proof/v0",
    proofProtocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
    benchmark: "matrix",
    task: "governance-organ-proof",
    admitted: admitted.admitted === true,
    rejectedRubberStamp: rejected.admitted === false,
    positives: admitted.evidence && Array.isArray(admitted.evidence.positives) ? admitted.evidence.positives.length : 0,
    negatives: admitted.evidence && Array.isArray(admitted.evidence.negatives) ? admitted.evidence.negatives.length : 0,
    allNegativesRejected: admitted.evidence && Array.isArray(admitted.evidence.negatives)
      ? admitted.evidence.negatives.every((row) => row.correctlyRejected === true)
      : false,
    novelty: admitted.evidence && admitted.evidence.novelty,
    reason: admitted.reason,
  };
}

async function proveSafeModify(ts = nowIso()) {
  let state = { items: ["base"] };
  const committed = await safeModify({
    read: () => cloneJson(state),
    write: (snapshot) => { state = cloneJson(snapshot); },
    apply: () => { state.items.push("child"); },
    check: () => ({ ok: state.items.includes("child"), battery: "child-visible" }),
  });
  let rollbackState = { items: ["base"] };
  const rolledBack = await safeModify({
    read: () => cloneJson(rollbackState),
    write: (snapshot) => { rollbackState = cloneJson(snapshot); },
    apply: () => { rollbackState.items.push("bad"); },
    check: () => ({ ok: false, battery: "forced-regression" }),
  });
  const rollbackOk = rolledBack.committed === false &&
    rollbackState.items.length === 1 &&
    rollbackState.items[0] === "base";
  return {
    ts,
    kind: "safe-modify",
    protocol: SAFE_MODIFY_PROOF_PROTOCOL,
    proofProtocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
    benchmark: "matrix",
    task: "governance-organ-proof",
    committed: committed.committed === true,
    rollbackOk,
    withheldUnverified: rolledBack.committed === false,
    verdictOk: committed.verdict?.ok === true,
  };
}

async function proveRepairOrgan(ts = nowIso()) {
  const dir = mkdtempSync(join(tmpdir(), "omega-governance-repair-"));
  try {
    const compPath = join(dir, "subject.mjs");
    writeFileSync(compPath, "export const VALUE = 1;\nexport const GUARD = 10;\n");
    const readNum = (re) => {
      const match = re.exec(readFileSync(compPath, "utf8"));
      return match ? Number(match[1]) : NaN;
    };
    const battery = [
      { name: "value", score: () => readNum(/VALUE\s*=\s*(-?\d+)/) },
      { name: "guard", score: () => readNum(/GUARD\s*=\s*(-?\d+)/) },
    ];
    const broken = { id: "subject", path: compPath };
    const result = await repairOrgan({
      broken,
      battery,
      applyFn: async (b, patch) => writeFileSync(b.path, patch.content),
      proposeFix: async () => ({
        diff: diffFor(compPath, "export const VALUE = 1;", "export const VALUE = 9;"),
        content: "export const VALUE = 9;\nexport const GUARD = 10;\n",
      }),
    });
    return {
      ts,
      kind: "repair-organ",
      protocol: REPAIR_ORGAN_PROOF_PROTOCOL,
      proofProtocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
      benchmark: "matrix",
      task: "governance-organ-proof",
      verified: result.verified === true,
      fixed: Boolean(result.fixed),
      rolledBack: result.rolledBack === true,
      delta: result.delta,
      reason: result.reason,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function provePruneOrgan(ts = nowIso()) {
  const makeWorld = () => {
    const registry = new Map([
      ["adder", { id: "adder", run: (a, b) => a + b }],
      ["deadcrutch", { id: "deadcrutch", run: () => 0 }],
    ]);
    const battery = () => {
      const adder = registry.get("adder");
      return {
        sum_task: adder && adder.run(2, 3) === 5 ? 1 : 0,
        other_task: 1,
      };
    };
    return { registry, battery };
  };
  const dead = makeWorld();
  const pruned = await pruneOrgan({
    candidate: { id: "deadcrutch", role: "tool", stats: { uses: 0, failures: 0, successes: 0 } },
    battery: dead.battery,
    removeFn: () => { dead.registry.delete("deadcrutch"); },
    readState: () => cloneJson([...dead.registry.entries()]),
    writeState: (snapshot) => {
      dead.registry.clear();
      for (const [key, value] of snapshot) dead.registry.set(key, value);
    },
  });
  const loadBearing = makeWorld();
  const beforeKeys = JSON.stringify([...loadBearing.registry.keys()].sort());
  const restored = await pruneOrgan({
    candidate: { id: "adder", role: "tool", stats: { uses: 0, failures: 0, successes: 0 } },
    battery: loadBearing.battery,
    removeFn: () => { loadBearing.registry.delete("adder"); },
    readState: () => cloneJson([...loadBearing.registry.entries()]),
    writeState: (snapshot) => {
      loadBearing.registry.clear();
      for (const [key, value] of snapshot) loadBearing.registry.set(key, value);
    },
  });
  const afterKeys = JSON.stringify([...loadBearing.registry.keys()].sort());
  return {
    ts,
    kind: "prune-organ",
    protocol: PRUNE_ORGAN_PROOF_PROTOCOL,
    proofProtocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
    benchmark: "matrix",
    task: "governance-organ-proof",
    pruned: pruned.pruned === true,
    noRegression: pruned.noRegression === true,
    restoredLoadBearing: restored.pruned === false && beforeKeys === afterKeys,
    regressionMetric: restored.regression?.metric || "",
  };
}

function proveSocietyMutationEvaluator(ts = nowIso()) {
  const root = mkdtempSync(join(tmpdir(), "omega-governance-socmut-"));
  try {
    const runner = resolve(root, "runner.mjs");
    writeFileSync(runner, [
      "import { mkdirSync, appendFileSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      "const ledger = process.env.OMEGA_ORG_LEDGER;",
      "mkdirSync(dirname(ledger), { recursive: true });",
      "const taskIndex = process.argv.indexOf('--task');",
      "const task = taskIndex >= 0 ? process.argv[taskIndex + 1] : 'heldout-a';",
      "appendFileSync(ledger, JSON.stringify({ benchmark: process.env.OMEGA_ORG_BENCHMARK || 'tb2', task, solved: true, oracle: 'pass', fresh: true, recalled: false }) + '\\n');",
    ].join("\n"));
    const evalResult = runPairedSocietyMutationEvaluation({
      plan: { id: "socact-proof", mutationId: "socmut-proof", pairedEval: { tasks: ["tb2:heldout-a"] } },
      parentRunnerScript: runner,
      childRunnerScript: runner,
      sourceProposal: { proposalId: "src-proof", childCommit: "abc123", syntaxOk: true },
      evalRoot: root,
      env: { ...process.env, OMEGA_ORG_BENCHMARK: "tb2" },
      timeoutMs: 30000,
    });
    return {
      ts,
      kind: "society-mutation-evaluator",
      protocol: SOCIETY_MUTATION_EVALUATOR_PROTOCOL,
      proofProtocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
      benchmark: "matrix",
      task: "governance-organ-proof",
      coverageOk: evalResult.coverageOk,
      smokeOk: evalResult.smokeOk,
      noRegression: evalResult.noRegression,
      parentScore: evalResult.parentScore,
      childScore: evalResult.childScore,
      tasks: evalResult.tasks,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runGovernanceOrganProofs({ ts = nowIso() } = {}) {
  const rows = [
    provePopulationSelection(ts),
    proveToolCompounding(ts),
    proveToolLifecycleRepair(ts),
    await proveOrganForgeAdmission(ts),
    await proveSafeModify(ts),
    await proveRepairOrgan(ts),
    await provePruneOrgan(ts),
    proveSocietyMutationEvaluator(ts),
  ];
  return {
    protocol: GOVERNANCE_ORGAN_PROOF_PROTOCOL,
    ts,
    rows,
    ok: rows.every((row) => {
      if (row.kind === "population-selection") return row.promote === true;
      if (row.kind === "tool-compounding") return Number(row.compoundable) > 0;
      if (row.kind === "tool-lifecycle-repair") return Number(row.flaggedCount) > 0;
      if (row.kind === "organ-forge-admission") return row.admitted === true && row.rejectedRubberStamp === true && row.allNegativesRejected === true;
      if (row.kind === "safe-modify") return row.committed === true && row.rollbackOk === true;
      if (row.kind === "repair-organ") return row.verified === true && row.fixed === true;
      if (row.kind === "prune-organ") return row.pruned === true && row.restoredLoadBearing === true;
      if (row.kind === "society-mutation-evaluator") return row.coverageOk === true && row.noRegression === true;
      return false;
    }),
  };
}

export async function runGovernanceOrganProofSelftest() {
  const proof = await runGovernanceOrganProofs({ ts: "2026-01-01T00:00:00.000Z" });
  const failures = [];
  const has = (kind) => proof.rows.find((row) => row.kind === kind);
  if (!proof.ok) failures.push("aggregate proof not ok");
  if (!has("population-selection")?.promote) failures.push("population-selection proof failed");
  if (!(has("tool-compounding")?.compoundable > 0)) failures.push("tool-compounding proof failed");
  if (!(has("tool-lifecycle-repair")?.flaggedCount > 0)) failures.push("tool-lifecycle-repair proof failed");
  if (!(has("organ-forge-admission")?.admitted && has("organ-forge-admission")?.rejectedRubberStamp)) failures.push("organ-forge-admission proof failed");
  if (!has("safe-modify")?.rollbackOk) failures.push("safe-modify rollback proof failed");
  if (!has("repair-organ")?.verified) failures.push("repair-organ proof failed");
  if (!has("prune-organ")?.restoredLoadBearing) failures.push("prune-organ restore proof failed");
  if (!has("society-mutation-evaluator")?.coverageOk) failures.push("society-mutation-evaluator coverage proof failed");
  console.log("[governance-organ-proof-selftest] " + (8 - failures.length) + " pass / " + failures.length + " fail");
  for (const failure of failures) console.error("  FAIL " + failure);
  return failures.length === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = await runGovernanceOrganProofSelftest() ? 0 : 1;
}
