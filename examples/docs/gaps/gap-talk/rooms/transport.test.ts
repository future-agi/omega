// The transport sees every send as bytes with its sender, topic and kind; the in-memory envelope does
// not carry the destination ids, which a custom transport receives in its publish options.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentRoom, type RoomMessageEvent } from "@omega/core";
import { main } from "./transport.ts";

export const EXPECTED = [
  'directed from planner on omega/shared-state: {"file":"src/health.ts"}',
  'broadcast from coder on (default topic): "patch ready"',
  "join tester, leave tester",
  'custom transport got: {"fromId":"planner","options":{"destinationIds":["coder"],"topic":"reviews"},"text":"{\\"file\\":\\"src/health.ts\\"}"}'
];

test("sends reach transport listeners and presence events fire", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { heard, published } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(heard[0]!.kind, "directed");
  assert.equal("destinationIds" in heard[0]!, false, "the loopback envelope does not say who it was for");
  assert.equal(published[0]!.options.reliable, undefined, "the room never asks for reliable delivery");
});

test("the default transport drops a send whose topic or sender id contains |", async () => {
  const people = ["lead", "a|b", "worker"].map((id) => ({
    id, kind: "agent" as const, displayName: id, permissions: { canSpeak: true, canHear: true, canAddress: true }
  }));
  const room = createAgentRoom({ participants: people });
  const heard: RoomMessageEvent[] = [];
  room.transport.onMessage((event) => heard.push(event));
  const piped = room.sendTo("lead", ["worker"], { n: 1 }, { topic: "team|alpha" });
  room.sendTo("a|b", ["worker"], { n: 2 });
  room.sendTo("lead", ["worker"], { n: 3 }, { topic: "team-alpha" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(piped.intent, "request", "the send itself returns normally");
  assert.equal(room.deliveryLog().filter((entry) => entry.status === "delivered").length, 3,
    "the room delivers all three to the worker");
  assert.deepEqual(heard.map((event) => event.topic), ["team-alpha"],
    "only the send with no | in its topic or sender id reaches a transport listener");
});

test("leave of an id that is not in the room changes nothing but still emits a presence event", () => {
  const room = createAgentRoom({
    participants: [{ id: "lead", kind: "agent", displayName: "lead", permissions: { canSpeak: true, canHear: true, canAddress: true } }]
  });
  const left: string[] = [];
  room.transport.onLeave((event) => left.push(event.participantId));
  room.leave("stranger");
  assert.deepEqual(room.participants().map((p) => p.id), ["lead"]);
  assert.deepEqual(left, ["stranger"]);
});
