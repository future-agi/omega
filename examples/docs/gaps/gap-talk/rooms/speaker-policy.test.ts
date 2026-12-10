// Speaker policies: the default rotates the floor in join order whoever asks; LlmSpeakerSelect hands it
// to your function's pick, and falls back to the requester when the function returns nothing or
// throws. The function is synchronous: a Promise is not a member id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmSpeakerSelect, createAgentRoom, type LlmSpeakerSelectFn } from "@omega/core";
import { main } from "./speaker-policy.ts";

export const EXPECTED = [
  "round robin, ana asks 4 times: ana, ben, cy, ana",
  "chair picks cy, ana asks:      cy",
  "chair has no pick, ana asks:   ana",
  "chair throws, ana asks:        ana"
];

test("each policy decides who holds a free floor", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

test("the policy's pick replaces the requester, who is not queued", () => {
  const people = ["ana", "cy"].map((id) => ({
    id, kind: "agent" as const, displayName: id, permissions: { canSpeak: true, canHear: true, canAddress: true }
  }));
  const room = createAgentRoom({ participants: people, speakerPolicy: new LlmSpeakerSelect(() => "cy") });
  assert.deepEqual(room.requestFloor("ana"), { holderId: "cy", queue: [] });
});

test("an async selection function fails: its Promise is taken as a member id", () => {
  const people = ["ana", "cy"].map((id) => ({
    id, kind: "agent" as const, displayName: id, permissions: { canSpeak: true, canHear: true, canAddress: true }
  }));
  const asyncPick = (async () => "cy") as unknown as LlmSpeakerSelectFn;
  const room = createAgentRoom({ participants: people, speakerPolicy: new LlmSpeakerSelect(asyncPick) });
  assert.throws(() => room.requestFloor("ana"), /participant "\[object Promise\]" is not in the room/);
});

test("a holder that asks again can lose the floor, and the pick is queued without asking", () => {
  const people = ["ana", "ben", "cy"].map((id) => ({
    id, kind: "agent" as const, displayName: id, permissions: { canSpeak: true, canHear: true, canAddress: true }
  }));
  const room = createAgentRoom({ participants: people }); // the default RoundRobinPolicy
  assert.deepEqual(room.requestFloor("ana"), { holderId: "ana", queue: [] });
  assert.deepEqual(room.requestFloor("ben"), { holderId: "ana", queue: ["ben"] }, "a queued request is kept");
  assert.deepEqual(room.requestFloor("ana"), { holderId: "ben", queue: ["cy"] },
    "ana held the floor and asked again: the policy's pick cy is queued, and ana loses the floor");
});
