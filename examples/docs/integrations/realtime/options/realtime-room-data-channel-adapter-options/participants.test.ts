import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRoom } from "../../fake-room.ts";
import { joinRoom } from "./participants.ts";

test("only listed, authorized participants drive the session; others get no reply", async () => {
  const room = new FakeRoom();
  joinRoom(room, new Set());
  await room.send({ id: "from-guest", kind: "realtime.session.start" }, "guest");
  assert.equal(room.published.length, 0, "a participant outside the list is dropped");
  await room.send({ id: "from-caller", kind: "realtime.session.start" }, "caller");
  assert.equal(room.published.find((m) => m.kind === "realtime.command.ack")?.requestId, "from-caller");
});

test("authorizeParticipant can refuse a listed identity", async () => {
  const room = new FakeRoom();
  const adapter = joinRoom(room, new Set(["PA_banned"]));
  await adapter.handleData(
    JSON.stringify({ id: "banned", kind: "realtime.session.start" }),
    { participant: { identity: "caller", sid: "PA_banned" }, topic: "omega.realtime" }
  );
  assert.equal(room.published.length, 0);
});
