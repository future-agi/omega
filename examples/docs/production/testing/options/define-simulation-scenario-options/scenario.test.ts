// The scenario's turns share one session: with session memory, the second turn's request carries the
// first turn in its system prompt. The persona is recorded, never sent as a user turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./scenario.ts";

const EXCHANGES = [
  replyExchange(MODELS.openai, { id: "01", text: "I've opened a refund for the duplicate charge on A-100." }),
  replyExchange(MODELS.openai, { id: "02", text: "The refund for A-100 arrives in 5 business days." })
];

test("two turns, one session, judged turn by turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: EXCHANGES }, main);
  const sim = result.result;

  assert.equal(sim.id, "charged-twice");
  assert.match(sim.sessionId, /^simulation-charged-twice-session_/);
  assert.deepEqual(sim.turnResults.map((turn) => turn.output.sessionId), [sim.sessionId, sim.sessionId]);
  assert.deepEqual(sim.turnResults.map((turn) => turn.judgeSpecs.map((judge) => judge.id)), [
    ["no-run-failure", "expected-output"],
    ["no-run-failure", "expected-output"]
  ]);
  assert.deepEqual([sim.passed, sim.passedTurns, sim.score], [true, 2, 1]);

  // Each request holds only its own turn. The second recalls the first answer, which names A-100,
  // through session memory: recall ranks the stored turns by how well they match the new input.
  assert.deepEqual(requests.map((r) => r.view.messages.map((m) => m.text)), [
    ["I was charged twice for order A-100."],
    ["How long does the refund take?"]
  ]);
  assert.equal(requests[0]!.view.system, "Answer billing questions in one sentence.");
  assert.match(requests[1]!.view.system, /Memory context[\s\S]*\[session\][^\n]*I've opened a refund for the duplicate charge on A-100\./);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["PASS  complaint: I've opened a refund for the duplicate charge on A-100."],
    ["PASS  follow-up: The refund for A-100 arrives in 5 business days."]
  ]);

  // The persona is recorded on the simulation's trace; it never becomes a message.
  const events = (result.app.runtime.trace as InMemoryTraceSink).events;
  const started = events.find((event) => event.kind === "simulation.started")!;
  assert.deepEqual(started.data.persona, {
    id: "frustrated-customer",
    name: "Frustrated customer",
    goals: ["Get the duplicate charge refunded"],
    traits: ["impatient"]
  });
  assert.ok(!JSON.stringify(requests.map((r) => r.body)).includes("impatient"));
});
