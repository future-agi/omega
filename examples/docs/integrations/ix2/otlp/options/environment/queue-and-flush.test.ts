// OMEGA_OTEL_MAX_QUEUE evicts the oldest trace whole; OMEGA_OTEL_FLUSH_MS ships an idle trace
// unfinished; OMEGA_OTEL_BATCH_SIZE splits a trace's spans across POSTs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startStandIn } from "../../../stand-in.ts";
import { main } from "./queue-and-flush.ts";
import { main as output } from "./queue-and-flush-output.ts";

test("the oldest run is dropped, the idle run is sent unfinished, and the batch size splits the POSTs", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startStandIn();
  try {
    await main(collector.url);
    const names = collector.requests.map((request) => request.body.resourceSpans[0].scopeSpans[0].spans[0].name);
    assert.deepEqual(
      names,
      ["invoke_agent b", "invoke_agent c", "invoke_agent d", "invoke_agent e", "memory.recalled"],
      "run a was evicted; run e's two spans went in two POSTs"
    );
    const quiet = collector.requests[2]!.body.resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(quiet.status.code, 0, "no run.finished yet: the root span is unset");
    const finished = collector.requests[3]!.body.resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(finished.status.code, 1, "a finished run's root span is OK");
  } finally {
    await collector.close();
  }
});

test("the output script prints each variable's effect", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "max queue 2: 2 unfinished runs exported, 1 dropped",
    "flush after 100 ms idle: 1 span sent unfinished",
    "batch size 1: 2 spans, one POST each",
    "collector: 5 POSTs: invoke_agent b, invoke_agent c, invoke_agent d, invoke_agent e, memory.recalled",
    "invoke_agent d status code: 0 (unset: the run had not finished)"
  ]);
});
