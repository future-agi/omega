import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaRealtimeSession } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output, RECORDED } from "./session-output.ts";
import { main } from "./session.ts";

test("both appended parts go to the model as one turn; the events rebuild the turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();
  assert.deepEqual(requests[0]!.view.messages.map((m) => m.text), ["Order 88,\nis it shipped yet?"]);
  assert.equal(result.turn.output.sessionId, "call-7");
  assert.equal(result.replay.turns[0]!.inputParts.length, 2);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "turn 1: Order 88 ships tomorrow.",
    "status: closed; replay: 1 turn(s)",
    "realtime.session.started",
    "realtime.input.appended",
    "realtime.turn.committed",
    "realtime.response.started",
    "realtime.response.model_stream",
    "realtime.response.delta",
    "realtime.response.completed",
    "realtime.session.closed"
  ]);
});

test("the default runtime has no model provider, so a commit fails and is recorded as failed", async () => {
  const session = new OmegaRealtimeSession({ agent: { id: "a", name: "A", instructions: "x", model: "openai:gpt-4o-mini" } });
  await session.appendInput("hi");
  await assert.rejects(session.commitTurn(), /No provider is registered for model 'openai:gpt-4o-mini'/);
  assert.equal((await session.events()).at(-1)!.kind, "realtime.response.failed");
  assert.equal(session.status, "active");
});

test("a closed session refuses input; closing twice does nothing", async () => {
  await withReplay({ exchanges: RECORDED }, main).then(() => undefined, () => undefined);
  const session = new OmegaRealtimeSession({ agent: { id: "a", name: "A", instructions: "x", model: "m" }, sessionId: "s" });
  await session.close();
  await session.close();
  await assert.rejects(session.appendInput("late"), /Realtime session s is closed\./);
  assert.deepEqual((await session.events()).map((e) => e.kind), ["realtime.session.closed"]);
});
