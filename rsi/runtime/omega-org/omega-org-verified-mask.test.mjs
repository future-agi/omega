// PROPOSED additional test file; integration needs the packet's explicit grant.
// omega-org.mjs is not a hermetic import: it freezes intrinsics, loads runtime/provider modules and starts the org.
// Execute its EXACT persistence/configuration blocks, not a rewritten wrapper, against real files/core stores/locks.
// This is bounded wiring coverage, not an end-to-end import of the live entry point.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as core from "../../../packages/core/dist/index.js";
import { ownField } from "../../../packages/core/dist/own-fields.js";
import { withSyncFileLock } from "../../components/sync-file-lock.mjs";

const HELD = "FleetHeldProbe0123456789";
const source = readFileSync(new URL("../omega-org.mjs", import.meta.url), "utf8");
function between(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, "the exact persistence source boundaries are present");
  return source.slice(from, to);
}
const config = between("const BRAIN_REDACTION =", "\nconst verifiedMemory =");
const io = between("function withBrainFileLock(name, fn) {", "\n// ── COMPOUNDING PERSISTENCE:");
const verified = between('  if (typeof verifiedMemory.saveVerified === "function") {', "\n}\n// FAILURE memory MERGE-ON-WRITE");
const decomposition = between('if (!SMOKE && typeof decompMemory.saveDecomposition === "function") {', "\n// ── SHARED TOOL LIBRARY:");
const taskMemoryLine = source.slice(source.indexOf("const runOrgOnTask = createTaskRuntime({")).split("\n").find((line) => line.startsWith("  verifiedMemory"));
assert.ok(typeof taskMemoryLine === "string", "the task runtime memory injection is present");

function install(dir, failLock = false) {
  const context = {
    core, ownField, BRAIN: dir, SMOKE: false,
    brainSecretValues: () => [HELD],
    readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, renameSync,
    redactVerifiedTreeDocument: core.redactVerifiedTreeDocument,
    withSyncFileLock: failLock ? () => { throw new Error("injected lock failure"); } : withSyncFileLock,
    process: { pid: process.pid, env: { OMEGA_BRAIN_LOCK_TIMEOUT_MS: "1000", OMEGA_BRAIN_LOCK_STALE_MS: "60000" } },
    console: { log() {} },
  };
  return runInNewContext(`${config}\n
    const verifiedMemory = new core.FileVerifiedTreeMemory(BRAIN + "/verified-tree.json", undefined, BRAIN_REDACTION);
    const decompMemory = new core.FileVerifiedTreeMemory(BRAIN + "/decompositions-tree.json", undefined, BRAIN_REDACTION);
    ${io}\n${verified}\n${decomposition}\n${mergeWinnerSource()}\n
    const taskDependencies = {\n${taskMemoryLine}\n};
    ({ verifiedMemory, decompMemory, writeTreeDoc, taskRecall: taskDependencies.verifiedMemory.recallVerified.bind(taskDependencies.verifiedMemory) });
  `, context, { timeout: 5000 });
}
function record(alias, key = alias) {
  return { goalKey: key, inputHash: "inputs", output: `winning ${HELD}`, [alias]: `winning ${HELD}`, evidence: `run ${HELD}`, certificateKind: "execute", taskId: key, benchmark: "fixture", artifactKind: alias, result: { ok: true, receipt: "executed" }, lineage: "fixture-lineage", verifiedAt: "2026-01-01T00:00:00Z", hits: 4 };
}
function checkContent(file) {
  const bytes = readFileSync(file, "utf8");
  assert.ok(!bytes.includes(HELD), "no content copy in the tree contains the held fixture");
  const doc = JSON.parse(bytes);
  assert.ok(doc.verified.length > 0 && doc.verified.every((r) => r.sanitized === true), "every changed record is marked");
  return doc;
}

for (const fallback of [false, true]) {
  test(`fleet ${fallback ? "core fallback" : "merge save"} masks all aliases and retained legacy records`, { timeout: 10_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-wrapper-mask-"));
    try {
      const file = join(dir, "verified-tree.json");
      writeFileSync(file, JSON.stringify({ verified: [record("patch", "legacy")], decompositions: [] }));
      const runtime = install(dir, fallback);
      for (const alias of ["code", "answer", "patch"]) runtime.verifiedMemory.saveVerified(record(alias));
      const doc = checkContent(file);
      assert.ok(doc.verified.length === 4, "all incoming and retained records survive");
      for (const alias of ["code", "answer", "patch"]) {
        const saved = doc.verified.find((r) => r.goalKey === alias);
        assert.ok(saved?.[alias] === "winning [redacted]" && saved.output === "winning [redacted]", "both winning text copies are masked");
        assert.ok(saved.result.ok === true && saved.result.receipt === "executed" && saved.lineage === "fixture-lineage" && saved.artifactKind === alias, "receipts and artifact identity survive");
      }
      assert.ok(!readFileSync(join(dir, "verified-wins.jsonl"), "utf8").includes(HELD), "new append-log entries use the same projection");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("fleet reconciliation and direct writeTreeDoc mask legacy aliases", { timeout: 10_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-reconcile-mask-"));
  try {
    const file = join(dir, "verified-tree.json");
    writeFileSync(file, JSON.stringify({ verified: [record("patch", "retained")], decompositions: [] }));
    const runtime = install(dir);
    writeFileSync(join(dir, "verified-wins.jsonl"), ["code", "answer", "patch"].map((alias) => JSON.stringify(record(alias))).join("\n") + "\n");
    assert.ok(runtime.verifiedMemory.reconcileWinLog() === 3, "reconciliation recovered all missing wins");
    assert.ok(checkContent(file).verified.length === 4, "reconciliation masks recovered and retained records");
    const other = join(dir, "direct-tree.json");
    runtime.writeTreeDoc(other, { verified: [record("answer")], decompositions: [] });
    checkContent(other);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fleet legacy recall projects content and preserves receipts without rewriting the file", { timeout: 10_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-recall-mask-"));
  try {
    const file = join(dir, "verified-tree.json");
    const original = JSON.stringify({ verified: [record("code")], decompositions: [] });
    writeFileSync(file, original);
    const runtime = install(dir);
    const recalled = runtime.verifiedMemory.recallVerified("code", "inputs");
    assert.ok(recalled?.sanitized === true && !JSON.stringify([recalled.output, recalled.evidence, recalled.code]).includes(HELD), "the normal recall override returns only masked content");
    assert.ok(recalled.goalKey === "code" && recalled.inputHash === "inputs" && recalled.certificateKind === "execute" && recalled.verifiedAt === "2026-01-01T00:00:00Z" && recalled.hits === 5 && recalled.result.ok === true && recalled.lineage === "fixture-lineage", "identity and receipts retain the existing advisory-hit semantics");
    assert.ok(readFileSync(file, "utf8") === original, "normal recall does not rewrite the shared file");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("three identical secret-bearing fleet splits keep stable text and count three successes", { timeout: 10_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-decomp-mask-"));
  try {
    const runtime = install(dir);
    const file = join(dir, "decompositions-tree.json");
    let previous = "";
    for (let round = 1; round <= 3; round += 1) {
      runtime.decompMemory.saveDecomposition("goal", [`use ${HELD}`, "ordinary step"]);
      const bytes = readFileSync(file, "utf8");
      const split = JSON.parse(bytes).decompositions[0];
      const text = JSON.stringify(split.subgoals);
      assert.ok(!bytes.includes(HELD) && split.goalKey === "goal" && split.sanitized === true, "the split is masked and marked without changing its identity");
      assert.ok(split.successCount === round && (round === 1 || text === previous), "identical canonical splits increment the counter");
      previous = text;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("task runtime injection treats sanitized recalls as misses but preserves clean recall", { timeout: 10_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-task-recall-mask-"));
  try {
    const file = join(dir, "verified-tree.json");
    const clean = { ...record("code", "clean"), output: "ordinary", code: "ordinary", evidence: "executed" };
    writeFileSync(file, JSON.stringify({ verified: [record("code"), clean], decompositions: [] }));
    const runtime = install(dir);
    assert.ok(runtime.taskRecall("code", "inputs") === undefined, "task prompts cannot label sanitized content verified");
    assert.ok(runtime.taskRecall("clean", "inputs")?.output === "ordinary", "unchanged verified recalls still reach the task runtime");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { copyFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createFleetQueueRuntime } from "./fleet-queue-runtime.mjs";

function mergeWinnerSource() {
  const at = source.indexOf("\nfunction mergeVerifiedWinner(");
  return at === -1 ? "" : source.slice(at);
}

function checkQueueEligibility(runtime, dir, task, eligible) {
  for (const recallOnly of [false, true]) {
    // Fault injection selects the real installed file-backed recall, never a fabricated result.
    const memory = recallOnly ? {
      snapshot() { throw new Error("snapshot unavailable for recovery regression"); },
      recallVerified: runtime.verifiedMemory.recallVerified.bind(runtime.verifiedMemory),
    } : runtime.verifiedMemory;
    for (const fresh of [false, true]) {
      const queue = createFleetQueueRuntime({
        BRAIN: dir, TEAM_ID: 0, NUM_TEAMS: 1, MATRIX_V2: false, SMOKE: true,
        FLEET_FRESH_COVERAGE: fresh, FLEET_RECALL_PROBE_TASKS: 0,
        SELECTED_BENCHMARKS: ["fixture"], ORG_LEDGER: join(dir, "empty-ledger.jsonl"),
        goalKeyOf: core.goalKeyOf, taskInputHash: (item) => core.inputHashOf(item.id),
        treeRecordKey: (item) => `${item.goalKey}:${item.inputHash}`,
        verifiedMemory: memory, readFileSync,
        currentFleetRunStartedAtIso: () => "2026-01-01T00:00:00.000Z",
      }, {});
      const result = queue.rebuildFleetPersistQueue([task], 0);
      assert.ok((fresh ? result.memoryPriority : result.verified) === (eligible ? 1 : 0), "queue snapshot and recall classifiers agree on the current winner's eligibility");
      assert.ok(result.unresolved === (eligible ? 0 : 1), "only a freshly certified clean replacement can suppress re-solving");
    }
  }
}

for (const fallback of [false, true]) {
  test(`same-key fresh clean verification recovers through ${fallback ? "core fallback" : "fleet merge"}`, { timeout: 10_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-reverify-mask-"));
    const before = process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY;
    try {
      process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY = "1";
      writeFileSync(join(dir, "empty-ledger.jsonl"), "");
      const task = { benchmark: "fixture", id: "reverified" };
      const goalKey = core.goalKeyOf(`${task.benchmark}:${task.id}`);
      const inputHash = core.inputHashOf(task.id);
      const original = { ...record("code", goalKey), inputHash, taskId: task.id };
      writeFileSync(join(dir, "verified-tree.json"), JSON.stringify({ verified: [original], decompositions: [] }));
      const runtime = install(dir, fallback);
      runtime.verifiedMemory.saveVerified(original);
      const projection = runtime.verifiedMemory.snapshot().verified[0];
      assert.ok(projection?.sanitized === true, "the initial secret-bearing winner is a projection");
      assert.ok(runtime.taskRecall(goalKey, inputHash) === undefined, "a projection is a task-memory miss");
      checkQueueEligibility(runtime, dir, task, false);
      runtime.verifiedMemory.saveVerified(projection);
      assert.ok(runtime.taskRecall(goalKey, inputHash) === undefined, "resaving a projection cannot recertify it");
      const clean = { ...original, output: "ordinary answer", code: "ordinary artifact", evidence: "fresh execution", verifiedAt: "2026-01-02T00:00:00Z", hits: 1 };
      runtime.verifiedMemory.saveVerified(clean);
      const stored = runtime.verifiedMemory.snapshot().verified[0];
      assert.ok(stored?.sanitized === undefined && stored.output === clean.output && stored.code === clean.code, "a fresh complete clean winner replaces the prior projection marker");
      assert.ok(stored.goalKey === goalKey && stored.inputHash === inputHash && stored.verifiedAt === clean.verifiedAt && stored.hits === 4 && stored.lineage === original.lineage && stored.result.receipt === original.result.receipt, "winner replacement keeps identity, receipt and maximum-hit semantics");
      assert.ok(runtime.taskRecall(goalKey, inputHash)?.output === clean.output, "task recall recovers after a new execution");
      checkQueueEligibility(runtime, dir, task, true);
      assert.ok(!readFileSync(join(dir, "verified-tree.json"), "utf8").includes(HELD), "re-verification leaves no held content in the tree");
    } finally {
      if (before === undefined) delete process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY;
      else process.env.OMEGA_ORG_FRESH_PRIORITIZE_MEMORY = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("retaining a sanitized content alias cannot recertify a partial winner", { timeout: 10_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-retained-mask-"));
  try {
    const runtime = install(dir);
    runtime.verifiedMemory.saveVerified(record("patch", "retained"));
    const clean = { goalKey: "retained", inputHash: "inputs", output: "ordinary", code: "ordinary artifact", evidence: "fresh execution", certificateKind: "execute", result: { ok: true, receipt: "fresh execution" } };
    runtime.verifiedMemory.saveVerified(clean);
    const partial = runtime.verifiedMemory.snapshot().verified[0];
    assert.ok(partial?.sanitized === true && partial.patch === "winning [redacted]", "a retained sanitized alias keeps the merged record ineligible");
    assert.ok(runtime.taskRecall("retained", "inputs") === undefined, "a partial replacement is still a task-memory miss");
    runtime.verifiedMemory.saveVerified({ ...clean, patch: "newly executed patch" });
    const complete = runtime.verifiedMemory.snapshot().verified[0];
    assert.ok(complete?.sanitized === undefined && complete.patch === "newly executed patch", "replacing all retained content permits recovery");
    assert.ok(complete.lineage === "fixture-lineage" && complete.result.receipt === "fresh execution" && complete.hits === 4, "prior-only receipts still merge and incoming receipts still win");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("source-only omega-org startup resolves an external core without local dist", { timeout: 30_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-source-loader-"));
  try {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const sourceOnly = join(dir, "source");
    // Flat copies of the three source directories in the pre-core import graph. No packages/, node_modules or dist.
    for (const relative of ["rsi/runtime", "rsi/runtime/omega-org", "rsi/components"]) {
      const target = join(sourceOnly, relative);
      mkdirSync(target, { recursive: true });
      for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".mjs")) copyFileSync(join(root, relative, entry.name), join(target, entry.name));
      }
    }
    const marker = join(dir, "resolved-core");
    const external = join(dir, "external-core.mjs");
    const coreUrl = new URL("../../../packages/core/dist/index.js", import.meta.url).href;
    // Load the REAL built distribution, then stop at the core seam before provider/benchmark startup or any live task.
    writeFileSync(external, `import * as core from ${JSON.stringify(coreUrl)};\nimport { writeFileSync } from "node:fs";\nif (typeof core.FileVerifiedTreeMemory !== "function") throw new Error("missing-core-export");\nwriteFileSync(${JSON.stringify(marker)}, "loaded");\nthrow new Error("resolved-core-stop");\n`);
    const entry = join(sourceOnly, "rsi/runtime/omega-org.mjs");
    const runner = `process.argv = [process.execPath, ${JSON.stringify(entry)}, "--smoke"];\ntry { await import(${JSON.stringify(entry)}); process.exitCode = 2; } catch (error) { process.exitCode = error instanceof Error && error.message === "resolved-core-stop" ? 0 : 1; }`;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", runner], {
      cwd: dir, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH || "", HOME: join(dir, "home"), OMEGA_CORE_DIST: external, OMEGA_LIVE_REPO: sourceOnly, OMEGA_CORE_ROOT: dir, OMEGA_CTX: join(dir, "ctx"), OMEGA_BRAIN_DIR: join(dir, "brain"), OMEGA_GATE_LANE: "1" },
    });
    assert.ok(!existsSync(join(sourceOnly, "packages/core/dist")), "the source-only worktree has no local core distribution");
    assert.ok(!child.error && child.signal === null && child.status === 0 && existsSync(marker), "the real entry-point module graph reaches the configured external built core");
    assert.ok(!existsSync(join(dir, "brain")), "the loader regression stops before live brain or provider startup");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
