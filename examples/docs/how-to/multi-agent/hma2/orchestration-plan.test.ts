// "Run an orchestration plan": a cycle is gated until the trace shows every work item finished,
// reviewed and integrated with its expected evidence; then it records a decision. The CLI runs the
// same cycle from the plan file and the committed trace.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FileAgentMailboxStore,
  createAgentOrchestrationPlan,
  createAgentOrchestrationTrace
} from "@omega/core";
import { FINISHED_AT, main as output } from "./orchestration-plan-output.ts";
import {
  PLAN_FILE,
  dispatchInto,
  main,
  recordFinished,
  recordLearned,
  runGate
} from "./orchestration-plan.ts";

const DIR = "examples/docs/how-to/multi-agent/hma2";
const loadPlan = () => createAgentOrchestrationPlan(JSON.parse(readFileSync(PLAN_FILE, "utf8")));

function omega(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "omega-orchestrate-home-"));
  return spawnSync(process.execPath, ["packages/cli/dist/index.js", "orchestrate", "run", ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
  });
}

test("step 1: the plan file fixes the plan's id and uses the default phases and merge strategy", () => {
  const plan = loadPlan();
  assert.equal(plan.planId, "release-2-4-0");
  assert.deepEqual(plan.workItems.map((item) => [item.id, item.owner.id, item.reviewer?.id]), [
    ["draft", "agent:writer", "agent:editor"],
    ["announce", "agent:writer", "agent:lead"]
  ]);
  assert.deepEqual(plan.phases, [
    "orient", "divide", "lease", "delegate", "synchronize", "review", "integrate", "consolidate"
  ]);
  assert.equal(plan.mergeStrategy, "reviewer_gate");
  assert.equal(plan.learningLoop.mode, "off");
  // Without planId and createdAt, the id is derived from a fingerprint that includes the time.
  const input = JSON.parse(readFileSync(PLAN_FILE, "utf8"));
  delete input.planId;
  delete input.createdAt;
  const a = createAgentOrchestrationPlan({ ...input, createdAt: "2026-09-25T09:00:00.000Z" });
  const b = createAgentOrchestrationPlan({ ...input, createdAt: "2026-09-25T09:00:01.000Z" });
  assert.notEqual(a.planId, b.planId);
});

test("step 2: before any work is recorded, the cycle is gated and dispatches nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const cycle = await runGate(loadPlan());
  assert.equal(cycle.status, "gated");
  assert.equal(cycle.decision, undefined);
  assert.equal(cycle.orchestrationReceipt.status, "blocked");
  assert.deepEqual(log.mock.calls[0]!.arguments, ["gated; blocked gates: synchronize, review, integrate"]);
  assert.deepEqual(cycle.gateBlockers.slice(0, 5), [
    "commitment_open:draft",
    "work_unfinished:draft",
    "review_missing:draft",
    "merge_missing:draft",
    "expected_evidence_missing:draft"
  ]);
});

test("step 3: each recorded item clears its own blockers; order and evidence are checked", async (t) => {
  t.mock.method(console, "log", () => {});
  const plan = loadPlan();

  const draftOnly = await runGate(plan, recordFinished(plan, { draft: ["notes/2.4.0.md"] }));
  assert.equal(draftOnly.status, "gated");
  assert.ok(draftOnly.gateBlockers.every((blocker) => !blocker.endsWith(":draft")));
  assert.ok(draftOnly.gateBlockers.includes("work_unfinished:announce"));

  // Evidence other than what the plan expects does not count.
  const wrongEvidence = await runGate(plan, recordFinished(plan, {
    draft: ["notes/draft.md"],
    announce: ["blog/2.4.0.md"]
  }));
  assert.equal(wrongEvidence.gateBlockers[0], "expected_evidence_missing:draft");

  // announce depends on draft: finishing it first is a blocker of its own.
  const outOfOrder = await runGate(plan, recordFinished(plan, { announce: ["blog/2.4.0.md"] }));
  assert.ok(outOfOrder.gateBlockers.includes("dependency_unfinished:announce"));
});

test("step 4: with both items recorded the cycle passes every gate and records a decision", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-orchestration-plan-test-"));
  const traceFile = join(dir, "nested", "release.trace.json");
  const { before, after } = await main(traceFile, FINISHED_AT);

  assert.equal(before.status, "gated");
  assert.equal(after.status, "dispatched");
  assert.equal(after.orchestrationReceipt.status, "ready");
  assert.deepEqual(after.gateBlockers, []);
  assert.deepEqual(after.orchestrationReceipt.gates.map((gate) => gate.status), [
    "passed", "passed", "passed", "passed", "passed", "passed", "passed", "skipped"
  ]);
  // No mailbox was given, so the decision dispatched no deliveries.
  assert.deepEqual(after.decision?.dispatched, []);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "gated; blocked gates: synchronize, review, integrate",
    "dispatched; blocked gates: none"
  ]);
  // The trace written for the CLI is the committed one.
  assert.deepEqual(
    JSON.parse(readFileSync(traceFile, "utf8")),
    JSON.parse(readFileSync(new URL("./release.trace.json", import.meta.url), "utf8"))
  );
});

test("variation: with the learning loop on, learnedMemoryRefs pass the consolidate gate", async (t) => {
  t.mock.method(console, "log", () => {});
  const input = JSON.parse(readFileSync(PLAN_FILE, "utf8"));
  delete input.learningLoop; // the default: consolidation_cycle
  const plan = createAgentOrchestrationPlan(input);
  const evidence = { draft: ["notes/2.4.0.md"], announce: ["blog/2.4.0.md"] };

  const unlearned = await runGate(plan, recordFinished(plan, evidence));
  assert.equal(unlearned.status, "gated");
  assert.deepEqual(unlearned.gateBlockers.slice(0, 2), [
    "learning_consolidation_missing:draft",
    "learning_consolidation_missing:announce"
  ]);

  const learned = await runGate(plan, recordLearned(plan, {
    draft: { evidence: evidence.draft, learned: ["memory:notes-style"] },
    announce: { evidence: evidence.announce, learned: ["memory:announce-template"] }
  }));
  assert.equal(learned.status, "dispatched");
  assert.equal(learned.orchestrationReceipt.gates.at(-1)?.status, "passed");
});

test("variation: a ready cycle delivers each item's delegation into the mailbox store", async (t) => {
  t.mock.method(console, "log", () => {});
  const plan = loadPlan();
  const dir = mkdtempSync(join(tmpdir(), "omega-orchestration-mailbox-"));
  const storeFile = join(dir, ".omega", "agent-mailboxes.json");

  // Gated: nothing is delivered, because dispatch waits for a ready receipt.
  const gated = await dispatchInto(plan, createAgentOrchestrationTrace(plan), storeFile);
  assert.equal(gated.cycle.status, "gated");
  assert.deepEqual(await new FileAgentMailboxStore(storeFile).listDeliveries({}), []);

  const trace = recordFinished(plan, { draft: ["notes/2.4.0.md"], announce: ["blog/2.4.0.md"] });
  const { cycle, sessionId } = await dispatchInto(plan, trace, storeFile);
  assert.equal(cycle.status, "dispatched");
  assert.deepEqual(cycle.decision?.dispatched.map((record) => record.workItemId), ["draft", "announce"]);

  // `omega agent-mailbox` reads the same store: two queued delegations for the writer.
  const listed = spawnSync(process.execPath, [
    "packages/cli/dist/index.js", "agent-mailbox", "deliveries",
    "--session-id", sessionId, "--to", "agent:writer", "--store", storeFile, "--json"
  ], { encoding: "utf8", env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" } });
  assert.equal(listed.status, 0, listed.stderr);
  const { deliveries } = JSON.parse(listed.stdout) as {
    deliveries: { status: string; message: { intent: string; contentSummary?: string } }[];
  };
  assert.deepEqual(deliveries.map((delivery) => [delivery.status, delivery.message.intent]), [
    ["queued", "delegation"],
    ["queued", "delegation"]
  ]);
});

test("the output script prints the two cycles", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "gated; blocked gates: synchronize, review, integrate",
    "dispatched; blocked gates: none"
  ]);
});

test("check that it works: omega orchestrate run --check exits 1 before and 0 after", () => {
  const now = ["--now", "2026-09-25T11:00:00.000Z"];
  const gated = omega("--plan", `${DIR}/release.plan.json`, ...now, "--check");
  assert.equal(gated.status, 1);
  assert.match(gated.stdout, /^Orchestration cycle GATED \(receipt status: blocked\):\n/);

  const ready = omega(
    "--plan", `${DIR}/release.plan.json`, "--trace", `${DIR}/release.trace.json`, ...now, "--check"
  );
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /^Orchestration cycle dispatched \(receipt: agent-orchestration-receipt-[0-9a-f]{16}\):\n/);
  assert.match(ready.stdout, /^ {2}dispatched: 0 work item\(s\)$/m);

  const json = JSON.parse(omega(
    "--plan", `${DIR}/release.plan.json`, "--trace", `${DIR}/release.trace.json`, ...now, "--json"
  ).stdout) as { status: string; receiptStatus: string };
  assert.deepEqual([json.status, json.receiptStatus], ["dispatched", "ready"]);
});
