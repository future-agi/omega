// InteractionRoomOptions, InteractionParticipant and RouteOptions: each field's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./interaction-room-options.ts";

export const EXPECTED = [
  "delivery ids: dr-1, dr-2, dr-3",
  "moderator speaks: sender_cannot_speak",
  "empty addresseeIds reach: mod",
  'route metadata on the trace: {"ticket":"T-9"}',
  "onDeliver f2: Bot -> Moderator, undefined, metadata undefined",
  'onDeliver f3: Bot -> Moderator, undefined, metadata {"ticket":"T-9"}'
];

test("default ids, onDeliver arguments, labels, empty addressees and route metadata", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result.ids, ["dr-1", "dr-2", "dr-3"], "the default id generator counts dr-1, dr-2, ...");
  assert.deepEqual(result.moderatorBlocked, ["sender_cannot_speak"], "the moderator role grants nothing");
  assert.deepEqual(result.emptyAddressees, ["mod"], "an empty addresseeIds is a broadcast");
  assert.deepEqual(result.taggedTrace!.metadata, { ticket: "T-9" }, "RouteOptions.metadata is on the delivery record");
  assert.deepEqual(result.calls, [
    "f2: Bot -> Moderator, undefined, metadata undefined",
    'f3: Bot -> Moderator, undefined, metadata {"ticket":"T-9"}'
  ], "onDeliver receives the delivery record, with the route's metadata");
});
