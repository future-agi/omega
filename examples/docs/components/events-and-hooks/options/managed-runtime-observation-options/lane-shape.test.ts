// ManagedRuntimeObservationOptions on a real agent-loop drive: `kinds` filters before any budget
// counts, `maxDataBytes` replaces a large payload with a summary marked `truncated`, and a full
// deferred queue sheds token-stream observations first, leaving `seq` gaps the warning counts.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main as example } from "./lane-shape.ts";
import { RECORDED, main } from "./lane-shape-no-key.ts";

const BULK = new Set(["model.stream.raw", "model.stream.delta"]);

test("kinds, maxDataBytes and a deferred queue each change what the sink receives", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();
  const { only, small, deferred } = result;

  // kinds: only the listed kinds arrive, numbered from 0, and nothing filtered counts as dropped.
  assert.deepEqual(only.map((o) => o.kind), ["run.started", "run.finished"]);
  assert.deepEqual(only.map((o) => o.seq), [0, 1]);
  assert.equal(only.some((o) => o.kind === "runtime.budget_warning"), false);

  // maxDataBytes: a payload over 96 bytes becomes a summary; short scalar fields survive.
  for (const o of small) {
    if (o.truncated) {
      assert.ok((o.data["omittedBytes"] as number) > 96, `${o.kind} was over the cap`);
      assert.ok(Array.isArray(o.data["omittedKeys"]));
    } else {
      assert.ok(Buffer.byteLength(JSON.stringify(o.data)) <= 96, `${o.kind} fits the cap`);
    }
  }
  const requested = small.find((o) => o.kind === "model.requested")!;
  assert.equal(requested.truncated, true);
  assert.equal(requested.data["model"], "openai:gpt-4o-mini", "scalars are kept in the summary");
  assert.equal(small.find((o) => o.kind === "run.started")!.truncated, undefined);

  // dispatch "deferred" with maxQueued 8: stream frames are shed before anything else.
  const seqs = deferred.map((o) => o.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "order is kept");
  assert.ok(seqs.some((seq, index) => index > 0 && seq !== seqs[index - 1]! + 1), "shedding leaves seq gaps");
  assert.equal(deferred.some((o) => BULK.has(o.kind)), false, "every token-stream observation was shed");
  assert.ok(deferred.some((o) => o.kind === "model.stream.started"));
  const warning = deferred.at(-1)!;
  assert.equal(warning.kind, "runtime.budget_warning");
  assert.equal(warning.data["droppedBulk"], 11);
  assert.equal(warning.data["droppedQueued"], warning.dropped);
  // The drive made 20 observations (seq 0 to 19) and the warning is seq 20. The warning's own
  // arrival displaced one more queued observation, which its counts do not include.
  const missing = 20 - (deferred.length - 1);
  assert.equal(missing, (warning.data["droppedQueued"] as number) + 1);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "kinds:        run.started, run.finished",
    "maxDataBytes: run.started whole",
    'maxDataBytes: agent.contract.evaluated truncated, omitted ["contract"]',
    "deferred:     seq 2 3 4 5 17 18 19 20",
    "              runtime.budget_warning: bulk 11, other 1, queued 12"
  ]);
});

test("the three drives share one task context and each completes", async (t) => {
  t.mock.method(console, "log", () => {});
  const ctx = await managedTaskContext("Where is order A-1042?");
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(ctx));
    for (const drive of [result.small, result.deferred]) {
      assert.ok(drive.some((o) => o.kind === "run.finished"));
      assert.ok(drive.every((o) => o.taskId === "task-1"));
    }
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
});
