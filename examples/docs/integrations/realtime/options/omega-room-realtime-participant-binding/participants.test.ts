// The participant and room fields, asserted on the binding's metadata and on each frame's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { FakeRoom, FakeSdkTrack, words } from "../../fake-room.ts";
import { bindRoom } from "./participants.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };
type Media = { media: { participant: Record<string, string>; metadata: Record<string, unknown> } };

test("the room and the counts are recorded; each track takes its participant's peer, call and metadata", async () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller-ana", "interpreter"], agent });
  const anaMic = new FakeSdkTrack("ana-mic", "audio");
  const anaCam = new FakeSdkTrack("ana-cam");
  const interpreterMic = new FakeSdkTrack("interpreter-mic", "audio");
  const binding = bindRoom(adapter, { anaMic, anaCam, interpreterMic });

  const roomProvider = (binding.metadata as { roomProvider: Record<string, unknown> }).roomProvider;
  assert.deepEqual(roomProvider.room, { plan: "pro", id: "RM_42", name: "Support 42", region: "eu" });
  assert.deepEqual([roomProvider.participantCount, roomProvider.trackCount, roomProvider.provider], [2, 3, "livekit"]);

  await anaMic.fire("frame", { data: words("hello") });
  await anaCam.fire("frame", { url: "https://cdn.example.com/f1.jpg" });
  await interpreterMic.fire("frame", { data: words("hola") });
  const [mic, cam, interpreter] = adapter.bridge.session.pendingInput.map((part) => (part.metadata as Media).media);
  assert.deepEqual(mic?.participant, { identity: "caller-ana", sid: "PA_ana", name: "Ana" });
  assert.deepEqual([mic?.metadata.tier, cam?.metadata.tier], ["gold", "silver"], "a track's metadata wins over its participant's");
  assert.deepEqual([(mic?.metadata.call as { id: string }).id, (interpreter?.metadata.call as { id: string }).id], ["call-7", "call-8"]);
  assert.deepEqual(interpreter?.participant, { identity: "interpreter" });
});
