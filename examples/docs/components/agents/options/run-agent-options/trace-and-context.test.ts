// `trace`, `contextVersions`, `contextCapture`: the events a run records, and the context record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./trace-and-context.ts";

test("the trace sink receives the run's events; contextCapture \"off\" drops the context checkpoint", async () => {
  const { result } = await withReplay({ exchanges: [answer("It shipped.", "01"), answer("It shipped.", "02")] }, main);
  const lifecycle = (kinds: string[]) => kinds.filter((kind) => !kind.startsWith("model.stream."));

  assert.deepEqual(lifecycle(result.kinds), [
    "run.started",
    "agent.contract.evaluated",
    "run.checkpointed",
    "model.requested",
    "model.responded",
    "run.finished"
  ]);
  assert.ok(result.kinds.includes("model.stream.delta"), "a streamed call also records its stream events");
  assert.ok(!result.quietKinds.includes("run.checkpointed"));
  assert.equal(result.records.length, 1, "one context record, from the captured run only");
  assert.equal(result.records[0]!.agentId, "support");
  assert.equal(result.records[0]!.traceId, result.captured.traceId);
});
