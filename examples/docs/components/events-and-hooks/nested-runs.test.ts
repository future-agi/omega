// Following a nested run: host observations carry runId === driveId, the member's own run.started
// names `<taskId>:nested:<nestedSessionId>`, and every member observation is attributed through
// that join. Every observation still carries the root taskId.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as noKey } from "./nested-runs-no-key.ts";
import { attribute } from "./nested-runs.ts";

test("observations are attributed to the host, the root run and the member", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await noKey();
  const { outcome, observed, rows } = result;
  assert.equal(outcome.kind, "completed");

  const drives = new Set(observed.map((o) => o.driveId));
  assert.equal(drives.size, 1, "one drive");
  assert.deepEqual([...new Set(observed.map((o) => o.taskId))], ["task-1"], "every observation carries the root taskId");
  assert.deepEqual(observed.map((o) => o.seq), observed.map((_, index) => index), "seq is dense within the drive");

  const host = rows.get("host")!;
  for (const o of host) {
    assert.equal(o.runId, o.driveId, "a host observation's runId is the driveId");
    assert.equal(o.traceId, o.driveId);
  }
  const started = observed.find((o) => o.kind === "subagent.started")!;
  assert.equal(started.data["nestedSessionId"], "shipping-1");
  const memberRuns = observed.filter((o) => o.kind === "run.started" && o.data["sessionId"] === "task-1:nested:shipping-1");
  assert.equal(memberRuns.length, 1, "the member's run.started carries the join key");
  const member = rows.get("member shipping-1")!;
  assert.ok(member.every((o) => o.runId === memberRuns[0]!.runId), "member rows share the member's runId");
  const root = rows.get("root run")!;
  assert.notEqual(root[0]!.runId, memberRuns[0]!.runId, "the root run and the member have different runIds");
  assert.equal(host.length + member.length + root.length, observed.length, "nothing is left unattributed");
  assert.equal(rows.get("unknown"), undefined);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "host                4  memory.recalled, agent.task.delegated, subagent.started, subagent.finished",
    "root run           33  run.started, agent.contract.evaluated, run.checkpointed, tool.started, tool.finished, run.finished",
    "member shipping-1  19  run.started, agent.contract.evaluated, run.checkpointed, run.finished"
  ]);
});

test("attribution partitions by drive before it orders by seq", () => {
  const base = { protocol: "omega-managed-runtime-observation/v1", narration: "show", at: "", taskId: "t", agentId: "a", workspaceId: "w", traceId: "", data: {} } as const;
  const a = [
    { ...base, driveId: "d1", seq: 0, kind: "run.started", runId: "r1", data: { sessionId: "t" } },
    { ...base, driveId: "d1", seq: 1, kind: "run.finished", runId: "r1" }
  ];
  const b = [
    { ...base, driveId: "d2", seq: 0, kind: "run.started", runId: "r2", data: { sessionId: "t" } },
    { ...base, driveId: "d2", seq: 1, kind: "run.finished", runId: "r2" }
  ];
  // Interleaved, as a stream that holds two drives would be.
  const rows = attribute([a[0]!, b[0]!, b[1]!, a[1]!] as never);
  assert.deepEqual(rows.get("root run")!.map((o) => `${o.driveId}:${o.seq}`), ["d1:0", "d1:1", "d2:0", "d2:1"]);
});
