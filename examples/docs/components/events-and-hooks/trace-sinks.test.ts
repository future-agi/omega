// CompositeTraceSink sends every event to both children, and list() reads from the in-memory one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CompositeTraceSink, ConsoleTraceSink, InMemoryTraceSink, runAgent, tool } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { installReplayFetch, replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./trace-sinks.ts";
import { RECORDED, main as noKey } from "./trace-sinks-no-key.ts";

test("list(traceId) returns one run's events; list() returns every run's", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.ok(result.firstRun.length > 0);
  assert.ok(result.firstRun.every((event) => event.traceId === result.first.traceId));
  assert.equal(result.firstRun[0]!.kind, "run.started");
  assert.equal(result.firstRun.at(-1)!.kind, "run.finished");
  assert.notEqual(result.first.traceId, result.second.traceId);
});

test("a composite of write-only sinks has no list", () => {
  assert.equal(new CompositeTraceSink([new ConsoleTraceSink()]).list, undefined);
  assert.equal(typeof new CompositeTraceSink([new ConsoleTraceSink(), new InMemoryTraceSink()]).list, "function");
});

test("a child that throws does not stop the composite or reach the caller", async () => {
  const later = new InMemoryTraceSink();
  const composite = new CompositeTraceSink([{ record: () => { throw new Error("disk full"); } }, later]);
  const event = { id: "e1", traceId: "t1", runId: "r1", kind: "run.started" as const, timestamp: "2026-09-25T00:00:00.000Z", data: {} };
  await composite.record(event);
  assert.equal(later.events.length, 1);
  assert.equal(composite.failureCount, 1);
});

test("a sink that throws fails the run, after the event it refused", async () => {
  let ran = 0;
  const lookup = tool({
    name: "lookup_order",
    description: "Look up the caller's order.",
    inputSchema: {},
    execute: () => {
      ran += 1;
      return { status: "shipped" };
    }
  });
  const replay = installReplayFetch({
    exchanges: [
      replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "lookup_order", arguments: {} }] })
    ]
  });
  try {
    await assert.rejects(
      runAgent(
        { name: "Support", instructions: "Look it up.", model: "openai:gpt-4o-mini", tools: [lookup] },
        "Where is my order?",
        { trace: { record: (event) => { if (event.kind === "tool.finished") throw new Error("disk full"); } } }
      ),
      /disk full/
    );
    assert.equal(ran, 1);
  } finally {
    replay.restore();
  }
});

test("the no-key runner prints the counts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.match(lines[0]!, /^first run: \d+ events, run\.started to run\.finished$/);
  assert.match(lines[1]!, /^both runs: \d+ events$/);
  assert.equal(lines[2], "model calls counted by the meter: 2");
  const first = Number(/first run: (\d+)/.exec(lines[0]!)![1]);
  const both = Number(/both runs: (\d+)/.exec(lines[1]!)![1]);
  assert.ok(both > first);
});
