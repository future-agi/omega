// ManagedRuntimeObservationOptions on a real agent-loop drive: every observation names the
// managed task, `seq` counts up by one with no gaps, and events past `maxEventsPerDrive` get no
// `seq` and are reported once, at the end of the drive, as a `runtime.budget_warning`.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./managed-observations.ts";
import { managedTaskContext } from "./managed-task-fixture.ts";
import { RECORDED, main as noKey } from "./managed-observations-no-key.ts";

test("the fixture context drives the real executor to completion", async (t) => {
  t.mock.method(console, "log", () => {});
  const ctx = await managedTaskContext("Where is order A-1042?");
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => main(ctx));
    assert.equal(result.outcome.kind, "completed");
    assert.equal(result.observed[0]!.workspaceId, "workspace-1");
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
});

test("the cap drops non-stream events and reports them once", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await noKey();
  const { outcome, observed } = result;
  assert.equal(outcome.kind, "completed");
  const seqs = observed.map((o) => o.seq);
  assert.deepEqual(seqs, observed.map((_, index) => index), "seq has no gaps");
  for (const o of observed) {
    const ids = [o.taskId, o.agentId, o.workspaceId];
    assert.deepEqual(ids, ["task-1", "support-agent", "workspace-1"]);
  }
  const nonStream = observed.filter(
    (o) => !o.kind.startsWith("model.stream.") && o.kind !== "runtime.budget_warning"
  );
  assert.equal(nonStream.length, 3, "maxEventsPerDrive admits three non-stream observations");
  const warnings = observed.filter((o) => o.kind === "runtime.budget_warning");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0], observed.at(-1));
  assert.equal(warnings[0]!.data["droppedSemantic"], warnings[0]!.dropped);
  assert.equal(warnings[0]!.data["droppedBulk"], 0, "stream events have their own budget");
  assert.ok((warnings[0]!.dropped ?? 0) > 0);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "seq 0   memory.recalled           show",
    "seq 1   run.started               show",
    "seq 2   agent.contract.evaluated  internal",
    "seq 14  runtime.budget_warning    show-degraded, dropped 6",
    "stream observations: 11, seq 3 to 13",
    "outcome: completed, agent support-agent"
  ]);
});
