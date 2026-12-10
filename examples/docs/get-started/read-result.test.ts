// See your run: what the result of one run holds, and what its trace events carry. The events
// record that a tool ran and whether it succeeded, not its arguments or its output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./hello-no-key.ts";
import { main } from "./read-result-no-key.ts";
import { main as readResult } from "./read-result.ts";

test("the result holds the answer, the tool results, the messages and the usage", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "agent: weather-helper",
    "answer: In Lisbon today it is sunny and 24 degrees.",
    'tool result: get_weather ok=true {"city":"Lisbon","forecast":"sunny, 24 degrees"}',
    "messages: system, user, assistant, tool, assistant",
    'usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120}',
    "trace: 33 events for this run, run.started to run.finished"
  ]);
  assert.ok(result.events.every((event) => event.traceId === result.result.traceId));
});

test("each event is { id, traceId, runId, kind, timestamp, data }, and tool events carry no arguments", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, readResult);
  const byKind = (kind: string) => result.events.find((event) => event.kind === kind)!;
  for (const event of result.events) {
    assert.deepEqual(Object.keys(event).sort(), ["data", "id", "kind", "runId", "timestamp", "traceId"]);
  }
  assert.deepEqual(Object.keys(byKind("run.started").data).sort(), ["agentId", "agentName", "sessionId"]);
  assert.equal(byKind("model.requested").data.toolCount, 1);
  assert.deepEqual(Object.keys(byKind("model.responded").data).sort(), ["finishReasons", "hasHandoff", "hasToolCalls", "providerName", "responseId", "responseModel", "timeToFirstChunkMs", "turn", "usage"]);
  assert.deepEqual(Object.keys(byKind("model.responded").data.usage as object).sort(), ["inputTokens", "outputTokens", "totalTokens"]);
  assert.deepEqual(Object.keys(byKind("tool.started").data).sort(), ["annotations", "callId", "name", "toolDescription"]);
  assert.deepEqual(Object.keys(byKind("tool.finished").data).sort(), ["callId", "durationMs", "name", "ok"]);
  assert.deepEqual(Object.keys(byKind("run.finished").data).sort(), ["learningItems", "memoriesWritten", "toolResults"]);
  assert.ok(!JSON.stringify(result.events).includes("sunny, 24 degrees"), "the tool's output is not in the trace");
});
