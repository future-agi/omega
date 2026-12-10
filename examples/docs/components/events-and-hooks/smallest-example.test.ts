// The sink receives every trace event of the run, in the order the runtime records them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent, tool } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main } from "./smallest-example.ts";
import { RECORDED, main as noKey } from "./smallest-example-no-key.ts";

test("the sink sees the lifecycle in order, with the tool name on tool events", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result.lines, [
    "run.started",
    "model.requested",
    "tool.started lookup_order",
    "tool.finished lookup_order",
    "model.requested",
    "run.finished"
  ]);
  assert.equal(result.result.content, "Order A-1042 has shipped.");
});

test("every event carries the run's trace id, and the sink is called for every kind", async () => {
  const sink = new InMemoryTraceSink();
  const lookup = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const { result } = await withReplay({ exchanges: RECORDED }, () =>
    runAgent(
      { name: "Order support", instructions: "Call lookup_order, then answer.", model: "openai:gpt-4o-mini", tools: [lookup] },
      "Where is order A-1042?",
      { trace: sink }
    )
  );
  assert.ok(sink.events.length > 6);
  assert.ok(sink.events.every((event) => event.traceId === result.traceId));
  assert.ok(sink.events.some((event) => event.kind === "model.stream.delta"));
  assert.ok(sink.events.some((event) => event.kind === "agent.contract.evaluated"));
  assert.ok(sink.events.some((event) => event.kind === "run.checkpointed"));
  assert.equal(sink.events[0]!.kind, "run.started");
  assert.equal(sink.events.at(-1)!.kind, "run.finished");
});

test("the no-key runner prints the lifecycle and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "run.started",
    "model.requested",
    "tool.started lookup_order",
    "tool.finished lookup_order",
    "model.requested",
    "run.finished",
    "answer: Order A-1042 has shipped."
  ]);
});
