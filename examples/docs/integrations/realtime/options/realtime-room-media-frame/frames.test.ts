// The frame fields and the append options, asserted on the pending parts and the recorded events.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter, type RealtimeEvent } from "@omega/core";
import { FakeRoom, words } from "../../fake-room.ts";
import { sendClip } from "./frames.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };
const newAdapter = () => createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller", "caller-ana", "from-track", "from-participant"], agent, topic: "omega.realtime" });
const events = async (adapter: ReturnType<typeof newAdapter>, kind: string): Promise<RealtimeEvent[]> =>
  (await adapter.bridge.session.events()).filter((event) => event.kind === kind);

test("each frame becomes one part; its fields are recorded as the part's media metadata; bytes are base64", async () => {
  const adapter = newAdapter();
  const messages = await sendClip(adapter, words("hello"));
  const appended = await events(adapter, "realtime.input.appended");
  const [audio, video] = appended.map((event) => event.data);
  assert.deepEqual((audio?.metadata as { media: unknown }).media, {
    kind: "audio",
    mimeType: "audio/pcm",
    participant: { identity: "caller-ana", sid: "PA_ana" },
    sequence: 1,
    timestampMs: 1_000,
    durationMs: 20,
    final: false,
    metadata: { gainDb: -3 }
  });
  assert.equal(audio?.source, "transport", "source defaults to transport");
  assert.deepEqual((audio?.metadata as { transport: unknown }).transport, {
    provider: "omega-room", adapterTopic: "omega.realtime", kind: "audio",
    participant: { identity: "caller-ana", sid: "PA_ana" }, metadata: { gainDb: -3 }
  });
  assert.equal(video?.source, "frontend");
  assert.equal((video?.metadata as { camera: string }).camera, "front");
  assert.deepEqual(video?.part, {
    type: "video", hasData: false, hasUrl: true, url: "https://cdn.example.com/clips/42.mp4", mimeType: "video/mp4",
    metadata: { media: { kind: "video", mimeType: "video/mp4" } }
  });

  const committed = (await events(adapter, "realtime.turn.committed"))[0]?.data;
  assert.equal((committed?.inputParts as unknown[]).length, 2);
  assert.equal((committed?.metadata as { reason: string }).reason, "clip sent");
  assert.ok(messages.length > 0, "commitMediaTurn returns the messages it published");
});

test("the part carries the bytes base64-encoded; a string is taken as it is", async () => {
  const adapter = newAdapter();
  await adapter.appendMediaFrame({ kind: "audio", data: words("hello") });
  await adapter.appendMediaFrame({ kind: "audio", data: "aGVsbG8=" });
  await adapter.appendMediaFrame({ kind: "audio", data: words("hello").buffer as ArrayBuffer });
  assert.deepEqual(adapter.bridge.session.pendingInput.map((part) => (part as { data?: string }).data), ["aGVsbG8=", "aGVsbG8=", "aGVsbG8="]);
});

test("a frame with neither data nor url throws", async () => {
  await assert.rejects(newAdapter().appendMediaFrame({ kind: "video" }), /Realtime room video media frame requires data or url\./);
});

test("track and participant fill in what the frame leaves out: the MIME type, then the speaker, track first", async () => {
  const adapter = newAdapter();
  await adapter.appendMediaFrame({
    kind: "audio",
    data: words("hello"),
    track: { id: "mic-7", mimeType: "audio/opus", participantIdentity: "from-track" },
    participant: { identity: "from-participant", name: "Ana" }
  });
  const [event] = await events(adapter, "realtime.input.appended");
  assert.deepEqual((event?.data.metadata as { media: unknown }).media, {
    kind: "audio",
    mimeType: "audio/opus",
    track: { id: "mic-7", mimeType: "audio/opus", participantIdentity: "from-track" },
    participant: { identity: "from-track", name: "Ana" }
  });
});
