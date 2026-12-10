import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRoom } from "../../fake-room.ts";
import { joinRoom } from "./interrupt.ts";

test("an interrupt command reaches every interrupt sink, then onInterrupt, and is acknowledged", async () => {
  const room = new FakeRoom();
  const { stopped } = joinRoom(room);
  await room.send({ id: "i1", kind: "realtime.response.interrupt", reason: "caller spoke" });
  assert.deepEqual(stopped, ["speaker: stop playback", "onInterrupt: caller spoke"]);
  const ack = room.published.find((m) => m.kind === "realtime.command.ack");
  assert.equal(ack?.requestId, "i1");
  assert.equal(ack?.result?.status, "interrupted");
});
