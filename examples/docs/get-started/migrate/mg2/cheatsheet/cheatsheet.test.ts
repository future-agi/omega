// The cheatsheet blocks, each run keyless against recorded OpenAI replies, with the effect each block
// claims asserted: the tool ran, the handoff routed, the approval gated, the JSON validated, the
// workflow ran its steps, memory recalled the first turn, and the trace recorded the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import {
  appWithHandoff,
  askFirst,
  main,
  runOnce,
  traced,
  typedJson,
  withMemory,
  workflow
} from "./cheatsheet.ts";

const MODEL = "openai:gpt-4o-mini";
const say = (id: string, text: string) => replyExchange(MODEL, { id, text });
const call = (id: string, name: string, args: Record<string, unknown>) =>
  replyExchange(MODEL, { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });

const RUN_ONCE = [call("01", "lookup_order", { orderId: "A-1042" }), say("02", "A-1042 has shipped.")];
const HANDOFF = [
  call("03", "omega_handoff", { agent: "billing", reason: "Duplicate charge." }),
  say("04", "The duplicate charge is refunded.")
];
const ASK = [call("05", "refund", { orderId: "A-1" }), say("06", "A-1 is refunded.")];
const JSON_REPLY = [say("07", '{"category":"billing"}')];
const WORKFLOW = [say("08", "2.4 fixes uploads.")];
const MEMORY = [say("09", "Noted."), say("10", "Gate B12.")];
const TRACED = [say("11", "Hi.")];

test("runOnce: the tool runs and the answer comes back with usage", async () => {
  const { result } = await withReplay({ exchanges: RUN_ONCE }, runOnce);
  assert.equal(result.answer, "A-1042 has shipped.");
  assert.deepEqual(result.calls[0]!.content, { orderId: "A-1042", status: "shipped" });
  assert.ok((result.usage?.totalTokens ?? 0) > 0);
});

test("appWithHandoff: triage routes to billing, and the session's history is kept", async () => {
  const { result } = await withReplay({ exchanges: HANDOFF }, appWithHandoff);
  assert.equal(result.answeredBy, "billing");
  assert.ok(result.history.some((message) => message.role === "user"));
});

test("askFirst: the handler approves A-1 and refuses any other order before it runs", async () => {
  const { result } = await withReplay({ exchanges: ASK }, askFirst);
  assert.deepEqual(result.toolResults[0]!.content, { orderId: "A-1", refunded: true });
  const other = [call("05", "refund", { orderId: "B-2" }), say("06", "B-2 was not refunded.")];
  const { result: refused } = await withReplay({ exchanges: other }, askFirst);
  assert.equal(refused.toolResults[0]!.ok, false);
  assert.equal((refused.toolResults[0]!.content as { approval: string }).approval, "rejected");
});

test("typedJson: runJson returns the validated value", async () => {
  const { result } = await withReplay({ exchanges: JSON_REPLY }, typedJson);
  assert.deepEqual(result, { category: "billing" });
});

test("workflow: input, agent step and output run in order", async () => {
  const { result } = await withReplay({ exchanges: WORKFLOW }, workflow);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.steps.map((step) => step.nodeId), ["input", "sum", "final"]);
  assert.equal(result.output, "2.4 fixes uploads.");
});

test("withMemory: the second run recalls the first turn into the system prompt", async () => {
  const { result, requests } = await withReplay({ exchanges: MEMORY }, withMemory);
  assert.match(requests[1]!.view.system, /My gate is B12\./);
  assert.equal(result.content, "Gate B12.");
});

test("traced: the run's events are recorded in order", async () => {
  const { result } = await withReplay({ exchanges: TRACED }, traced);
  assert.equal(result[0], "run.started");
  assert.equal(result.at(-1), "run.finished");
  assert.ok(result.includes("model.requested"));
});

test("main runs every block", async () => {
  const exchanges = [...RUN_ONCE, ...HANDOFF, ...ASK, ...JSON_REPLY, ...WORKFLOW, ...MEMORY, ...TRACED];
  const { result } = await withReplay({ exchanges }, main);
  assert.equal(result.appWithHandoff.answeredBy, "billing");
});
