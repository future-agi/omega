// Rooms under failure: a guarded handler keeps its own errors, an unguarded one becomes an unhandled
// rejection (the room does not await it), unknown ids throw, and an absent addressee is queued.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentRoom } from "@omega/core";
import { main } from "./failure.ts";

test("the guarded handler, the throws and the mailbox", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { queued } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'handler caught: lead -> worker: worker is busy, dropped {"value":"rebuild the index"}',
    'threw: InteractionRoom <room>: participant "ghost" is not in the room.',
    'threw: InteractionRoom <room>: participant "lead" is already in the room.',
    'threw: InteractionRoom <room>: participant "ghost" is not in the room.',
    "absent reviewer: recipient_not_in_room, 1 queued"
  ]);
  assert.equal(queued[0]!.message.content, "please review PR 12", "the mailbox keeps the raw payload");
});

test("an unguarded handler that throws is an unhandled rejection, and the send still returns", async () => {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  const previous = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", listener);
  try {
    const people = ["lead", "worker"].map((id) => ({
      id, kind: "agent" as const, displayName: id, permissions: { canSpeak: true, canHear: true, canAddress: true }
    }));
    const room = createAgentRoom({ participants: people, onDeliver: () => { throw new Error("handler boom"); } });
    const sent = room.sendTo("lead", ["worker"], "x");
    assert.equal(sent.to.id, "worker");
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.removeListener("unhandledRejection", listener);
    for (const handler of previous) process.on("unhandledRejection", handler);
  }
  assert.equal((seen[0] as Error).message, "handler boom");
});

test("onDeliver's message carries the room's default intent, not the per-call intent", () => {
  const intents: string[] = [];
  const people = ["lead", "worker"].map((id) => ({
    id, kind: "agent" as const, displayName: id, permissions: { canSpeak: true, canHear: true, canAddress: true }
  }));
  const room = createAgentRoom({
    participants: people,
    defaultIntent: "status",
    onDeliver: (_frame, _from, _to, message) => { intents.push(message.intent); }
  });
  const returned = room.sendTo("lead", ["worker"], { ask: "scope?" }, { intent: "negotiation" });
  assert.equal(returned.intent, "negotiation");
  assert.deepEqual(intents, ["status"]);
});
