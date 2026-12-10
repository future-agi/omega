// Keyless test for cookbook 44. Run: node --test examples/cookbook/44-crash-recovering-governed-process/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { tempDir } from "../_shared/fixtures.mjs";
import { METRICS, SCRIPTED_USAGE, bootHarness, createModel, defineReportWriter, defineScanner, runDrill } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1 (the worker inherits this env).
delete process.env.OMEGA_LIVE_VERTEX;

const freshRoot = () => realpathSync(tempDir("omega-cookbook-44-test-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a report writer makes one model call, charges its tokens, and its report is verified, promoted and stored", async () => {
  const harness = await bootHarness(freshRoot());
  const model = createModel();
  const run = await defineReportWriter(harness, { model }).start();

  // One model call, shown tonight's metrics.
  assert.equal(model.calls, 1);
  assert.equal(model.requests[0].messages.at(-1).content, `Metrics: ${JSON.stringify(METRICS)}`);

  // The process ended normally and its spend is the model's reported usage.
  assert.equal(run.error, undefined);
  assert.equal(run.record.status, "stopped");
  assert.equal(run.record.identity.role, "report-writer");
  assert.deepEqual(run.record.permissions, ["reports:write"]);
  assert.deepEqual(run.record.budget, { maxTokens: 4_000 });
  assert.equal(run.record.spend.tokens, SCRIPTED_USAGE.totalTokens);

  // The check passed, the harness promoted it, and the report is a hash-verified artifact.
  assert.equal(run.value.verified, "passed");
  assert.equal(run.receipts.length, 1);
  assert.equal(run.receipts[0].verifier.trustTier, "strong");
  assert.deepEqual(run.promotions.map((decision) => decision.decision), ["promote"]);
  assert.equal(harness.os.promotion.ledger.size(), 1);
  assert.equal(await harness.os.artifacts.getText(run.value.artifact), `# Support status\n\n${run.value.draft}\n`);
  assert.equal((await harness.os.artifacts.verify(run.value.artifact)).status, "verified");

  // The draft is in memory, scoped to this process and tagged.
  const drafts = harness.os.memory.list().filter((event) => event.tags?.includes("draft"));
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].scope.id, `process:${run.record.ref.id}`);
  assert.equal(drafts[0].producer.processId, run.record.ref.id);
  assert.equal(drafts[0].content.text, "Closed 39 of 42 new tickets; p95 first response 18 min; 1 incident.");
  await harness.stop();
});

let drill;
const runDrillOnce = async () => (drill ??= await runDrill({ root: freshRoot() }));

test("after a SIGKILL the next boot finds the process still running, with its spend and its draft", async () => {
  const run = await runDrillOnce();
  assert.equal(run.crash.signal, "SIGKILL");
  assert.deepEqual(run.atBoot, [
    { id: run.crash.processId, name: "report-writer", status: "running", spend: { tokens: SCRIPTED_USAGE.totalTokens, costUsd: 0 } }
  ]);

  // Recovery failed the orphan with a reason, and found the draft it had written before it died.
  assert.equal(run.recovery.orphans.length, 1);
  const [orphan] = run.recovery.orphans;
  assert.equal(orphan.ref.id, run.crash.processId);
  assert.equal(orphan.status, "failed");
  assert.equal(orphan.endReason, "host died while running; main() is not resumed");
  assert.deepEqual(orphan.events.map((event) => event.type), ["spawned", "started", "spend_recorded", "failed"]);
  assert.equal(run.recovery.draft, "Closed 39 of 42 new tickets; p95 first response 18 min; 1 incident.");
});

test("the rerun finishes from the saved draft without a model call, and the next boot sees every outcome", async () => {
  const run = await runDrillOnce();
  // A new process id, no model call (no tokens charged), same draft, verified and promoted.
  assert.notEqual(run.rerun.record.ref.id, run.crash.processId);
  assert.equal(run.rerun.record.status, "stopped");
  assert.equal(run.rerun.record.spend.tokens, 0);
  assert.equal(run.rerun.value.reusedDraft, true);
  assert.equal(run.rerun.value.verified, "passed");
  assert.deepEqual(run.rerun.promotions.map((decision) => decision.decision), ["promote"]);
  assert.equal(run.report, `# Support status\n\n${run.recovery.draft}\n`);
  assert.equal(run.integrity.status, "verified");

  // The dead process's cleanup is in a finally block that never ran; the next boot removed its workspace.
  assert.equal(run.orphanWorkspaceLeft, false);
  assert.ok(!existsSync(run.crash.workspace));

  // A fresh boot reads all three outcomes back from disk, and the one promotion.
  assert.deepEqual(run.finalTable.map((record) => [record.name, record.status]), [
    ["report-writer", "failed"],
    ["report-writer", "stopped"],
    ["page-scanner", "killed"]
  ]);
  assert.deepEqual(run.ledger, ["promote"]);
  const table = JSON.parse(readFileSync(join(run.root, "state", "process", "kernel.snapshot.json"), "utf8"));
  assert.equal(JSON.stringify(table).includes(run.crash.processId), true);
});

test("the scanner is killed by the page that crosses maxCostUsd, and the throw unwinds main", async () => {
  const run = await runDrillOnce();
  assert.equal(run.scan.record.status, "killed");
  assert.equal(run.scan.error.code, "budget_exceeded");
  assert.equal(run.scan.value, undefined);
  assert.equal(run.scan.record.endReasonCategory, "budget");
  assert.match(run.scan.record.endReason, /^Killed on budget breach: costUsd 0\.06\d* > 0\.05\.$/);
  assert.equal(run.scan.record.events.filter((event) => event.type === "pressure").length, 1);

  // Pages 1 and 2 were recorded; page 3's charge crossed the budget before its note was written.
  const harness = await bootHarness(run.root);
  const pages = harness.os.memory.list().filter((event) => event.producer.processId === run.scan.record.ref.id).map((event) => event.content.text);
  assert.deepEqual(pages, ["scanned page 1", "scanned page 2"]);
  await harness.stop();
});

test("spend equal to the budget is within it: the check is strictly greater-than", async () => {
  const harness = await bootHarness(freshRoot());
  const run = await defineScanner(harness, { pages: 2, costPerPageUsd: 0.02, maxCostUsd: 0.04 }).start();
  assert.equal(run.record.status, "stopped");
  assert.deepEqual(run.value, { scanned: 2 });
  await harness.stop();
});

test("a token budget smaller than the model's usage kills the writer after the call, before anything is written", async () => {
  const harness = await bootHarness(freshRoot());
  const model = createModel();
  const run = await defineReportWriter(harness, { model, budget: { maxTokens: 100 } }).start();
  assert.equal(model.calls, 1); // the call was made, and paid for, before its usage was reported
  assert.equal(run.record.status, "killed");
  assert.equal(run.error.code, "budget_exceeded");
  assert.equal(run.record.spend.tokens, SCRIPTED_USAGE.totalTokens);
  assert.equal(harness.os.memory.list().length, 0); // no draft
  assert.deepEqual([run.receipts.length, run.promotions.length], [0, 0]); // no check, no promotion
  assert.deepEqual(await harness.os.artifacts.list(), []); // no report
  await harness.stop();
});

test("maxWallMs: a timer kills a process that never records spend", async () => {
  const harness = await bootHarness(freshRoot());
  const quiet = await harness
    .defineAgentProcess({ name: "quiet", budget: { maxWallMs: 50 }, main: async () => (await sleep(200), "finished") })
    .start();
  assert.equal(quiet.record.status, "killed"); // killed at the 50 ms deadline without any recordSpend
  assert.equal(quiet.error.code, "budget_exceeded");
  assert.equal(quiet.value, undefined);

  const flagged = await harness
    .defineAgentProcess({ name: "flagged", budget: { maxWallMs: 50, killOnExceeded: false }, main: async () => (await sleep(200), "finished") })
    .start();
  assert.equal(flagged.record.status, "stopped"); // killOnExceeded: false starts no timer
  assert.equal(flagged.value, "finished");
  await harness.stop();
});

test("node examples/cookbook/44-crash-recovering-governed-process/index.mjs prints the crash, the recovery and the budget kill", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^crash: report-writer was killed \(SIGKILL\) after drafting$/m);
  assert.match(run.stdout, /^boot: 1 process in the table, report-writer running, tokens=204$/m);
  assert.match(run.stdout, /^recover: marked failed; draft recovered from memory: true$/m);
  assert.match(run.stdout, /^rerun: stopped, reused draft=true, check passed, promotion promote$/m);
  assert.match(run.stdout, /^scanner: killed \(budget_exceeded\), spent \$0\.06$/m);
  assert.match(run.stdout, /^next boot: report-writer=failed, report-writer=stopped, page-scanner=killed; ledger: promote$/m);
});
