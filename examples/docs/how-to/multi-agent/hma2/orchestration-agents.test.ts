// "Run an orchestration plan", variation "Run each item with an agent": the agent's answers become
// the evidence files, a run that ends well is recorded as merged and the cycle dispatches; a run the
// vendor refuses is recorded as failed, writes nothing, and the cycle is gated with work_failed.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentOrchestrationPlan } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { NOTES, POST, announceRefused, bothWritten } from "./orchestration-agents-replies.ts";
import { runWorkItems } from "./orchestration-agents.ts";
import { PLAN_FILE, runGate } from "./orchestration-plan.ts";

const AT = "2026-09-25T10:00:00.000Z";
const loadPlan = () => createAgentOrchestrationPlan(JSON.parse(readFileSync(PLAN_FILE, "utf8")));

test("each item's answer is saved as its evidence, recorded as merged, and the cycle dispatches", async (t) => {
  t.mock.method(console, "log", () => {});
  const plan = loadPlan();
  const outDir = mkdtempSync(join(tmpdir(), "omega-orchestration-agents-"));
  const { result: trace, requests } = await withReplay(
    { exchanges: bothWritten },
    () => runWorkItems(plan, outDir, AT)
  );
  assert.equal(requests.length, 2);
  assert.equal(readFileSync(join(outDir, "notes/2.4.0.md"), "utf8"), NOTES);
  assert.equal(readFileSync(join(outDir, "blog/2.4.0.md"), "utf8"), POST);

  const cycle = await runGate(plan, trace);
  assert.equal(cycle.status, "dispatched");
  assert.equal(cycle.orchestrationReceipt.status, "ready");
  assert.ok(cycle.orchestrationReceipt.evidenceRefs.includes("notes/2.4.0.md"));
  assert.ok(cycle.orchestrationReceipt.evidenceRefs.includes("blog/2.4.0.md"));
});

test("a run the vendor refuses is recorded as failed, writes nothing, and gates the cycle", async (t) => {
  t.mock.method(console, "log", () => {});
  const plan = loadPlan();
  const outDir = mkdtempSync(join(tmpdir(), "omega-orchestration-agents-"));
  const { result: trace } = await withReplay(
    { exchanges: announceRefused },
    () => runWorkItems(plan, outDir, AT)
  );
  assert.ok(existsSync(join(outDir, "notes/2.4.0.md")));
  assert.ok(!existsSync(join(outDir, "blog/2.4.0.md")));

  const cycle = await runGate(plan, trace);
  assert.equal(cycle.status, "gated");
  assert.ok(cycle.gateBlockers.includes("work_failed:announce"));
  assert.ok(cycle.gateBlockers.includes("expected_evidence_missing:announce"));
  assert.ok(cycle.gateBlockers.every((blocker) => !blocker.endsWith(":draft")));
});

test("an item whose owner has no agent in the map throws inside the run, and is recorded as failed", async (t) => {
  t.mock.method(console, "log", () => {});
  const input = JSON.parse(readFileSync(PLAN_FILE, "utf8"));
  input.workItems[1].ownerId = "agent:editor"; // a participant, with no agent in `agents`
  const plan = createAgentOrchestrationPlan(input);
  const outDir = mkdtempSync(join(tmpdir(), "omega-orchestration-agents-"));
  const { result: trace, requests } = await withReplay(
    { exchanges: bothWritten.slice(0, 1) },
    () => runWorkItems(plan, outDir, AT)
  );
  assert.equal(requests.length, 1);
  const cycle = await runGate(plan, trace);
  assert.equal(cycle.status, "gated");
  assert.ok(cycle.gateBlockers.includes("work_failed:announce"));
});
