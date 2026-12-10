// Keyless: the span tree the live tests compare with their captured files must not depend on the
// order a backend lists spans in. Jaeger and Langfuse list spans that start in the same millisecond
// in no stable order, and the two zero-length steps of the example's run often share one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spanTree, type LiveSpan } from "./live-backends.ts";

const TRACE = "0af7651916cd43dd8448eb211c80319c";

function span(name: string, spanId: string, start: number, end: number, parentId?: string): LiveSpan {
  return { name, spanId, parentId, traceId: TRACE, start, end, details: [] };
}

// The example's run as a backend stores it: both steps and the first model call start at 100,
// the tool call starts and ends at 140, in the same millisecond as the second model call's start.
const RUN: readonly LiveSpan[] = [
  span("invoke_agent order-desk", "root", 99, 200),
  span("agent.contract.evaluated", "contract", 100, 100, "root"),
  span("run.checkpointed", "checkpoint", 100, 100, "root"),
  span("chat openai:gpt-4o-mini", "chat-1", 100, 130, "root"),
  span("execute_tool lookup_order", "tool", 140, 140, "root"),
  span("chat openai:gpt-4o-mini", "chat-2", 140, 190, "root")
];

const EXPECTED = [
  "trace: 6 spans, one 32-hex-digit trace id",
  "invoke_agent order-desk",
  "  └─ agent.contract.evaluated",
  "  └─ run.checkpointed",
  "  └─ chat openai:gpt-4o-mini",
  "  └─ execute_tool lookup_order",
  "  └─ chat openai:gpt-4o-mini"
];

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

test("spanTree prints the same tree whatever order the backend lists same-time spans in", () => {
  const orders = permutations(RUN);
  assert.equal(orders.length, 720);
  for (const listed of orders) assert.deepEqual(spanTree(listed), EXPECTED, listed.map((item) => item.spanId).join(","));
});

test("spanTree counts trace ids and reports more than one", () => {
  const split = [...RUN.slice(0, 5), { ...RUN[5]!, traceId: "1".repeat(32) }];
  assert.equal(spanTree(split)[0], "trace: 6 spans, 2 trace ids");
});
