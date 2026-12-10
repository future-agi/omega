import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRoom } from "../../fake-room.ts";
import { joinRoom } from "./wiring.ts";

test("listens on the named event, publishes to the named participants, and copies every message to send", async () => {
  const room = new FakeRoom();
  const { adapter, audit, eventStore } = joinRoom(room);
  await room.send({ id: "ignored", kind: "realtime.session.start" }); // dataReceived: not listened to
  assert.equal(room.published.length, 0);
  await room.sendOn("data", { id: "c1", kind: "realtime.session.start" });
  assert.deepEqual(room.published.map((m) => [m.kind, m.channelId]), [
    ["realtime.event", "desk-channel"], ["realtime.command.ack", "desk-channel"]
  ]);
  // Both spellings: livekit-client reads destinationIdentities, @livekit/rtc-node reads destination_identities.
  assert.deepEqual(room.publishOptions[0], { reliable: false, topic: "omega.realtime", destinationIdentities: ["caller"], destination_identities: ["caller"] });
  assert.deepEqual(audit.map((m) => m.id), room.published.map((m) => m.id));
  assert.deepEqual((await eventStore.list()).map((e) => e.kind), ["realtime.session.started"]);
  adapter.stop();
});

test("channelId defaults to the topic", async () => {
  const room = new FakeRoom();
  const { createRealtimeRoomDataChannelAdapter } = await import("@omega/core");
  createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], topic: "desk", agent: { id: "a", name: "A", instructions: "x", model: "m" } }).start();
  await room.send({ id: "c1", kind: "realtime.session.start" }, "caller", "desk");
  assert.equal(room.published[0]!.channelId, "desk");
});

test("publishOptions.topic publishes on another topic than the one the adapter listens on", async () => {
  const room = new FakeRoom();
  const { createRealtimeRoomDataChannelAdapter } = await import("@omega/core");
  createRealtimeRoomDataChannelAdapter({
    room, allowedParticipantIdentities: ["caller"], topic: "in", publishOptions: { topic: "out" }, agent: { id: "a", name: "A", instructions: "x", model: "m" }
  }).start();
  await room.send({ id: "c1", kind: "realtime.session.start" }, "caller", "in");
  assert.deepEqual(room.publishOptions[0], { reliable: true, topic: "out", destinationIdentities: ["caller"], destination_identities: ["caller"] });
});
