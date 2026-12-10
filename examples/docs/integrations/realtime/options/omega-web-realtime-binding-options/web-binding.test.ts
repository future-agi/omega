// The web binding fields, asserted on the binding's metadata and on each frame's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter, type RealtimeEvent } from "@omega/core";
import { FakeDomTrack, FakeRoom, words } from "../../fake-room.ts";
import { bindVisitor } from "./web-binding.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };
const events = async (adapter: ReturnType<typeof createRealtimeRoomDataChannelAdapter>, kind: string): Promise<RealtimeEvent[]> =>
  (await adapter.bridge.session.events()).filter((event) => event.kind === kind);

test("the web binding records its counts; a browser track's state rides on every frame; the peer is the visitor", async () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["visitor-7"], agent });
  const mic = new FakeDomTrack("mic-track");
  async function* screen() { yield { url: "https://cdn.example.com/screen-1.png", mimeType: "image/png" }; }
  const binding = bindVisitor(adapter, mic, screen());

  const metadata = binding.metadata as { webProvider: Record<string, unknown>; widget: string; peer: unknown };
  assert.deepEqual(metadata.webProvider, {
    id: "browser-desk", provider: "browser-desk", package: "@omega/realtime-web-provider",
    credentialStatus: "not_resolved", trackCount: 1, frameSourceCount: 1
  });
  assert.equal(metadata.widget, "v2");

  assert.equal(mic.listenerCount("frame"), 0, "autoStartMedia: false subscribes nothing yet");
  binding.startMedia();
  assert.equal(mic.listenerCount("frame"), 1, "a track with only addEventListener works");
  await Promise.all(binding.mediaSubscriptions.map((s) => ("closed" in s ? s.closed : undefined)));
  await mic.fire("frame", { data: words("hello"), final: true });

  const appended = await events(adapter, "realtime.input.appended");
  const [screenFrame, micFrame] = appended.map((event) => event.data);
  assert.equal(screenFrame?.source, "frontend");
  assert.equal(micFrame?.source, "transport", "a web track's source defaults to transport");
  const media = (micFrame?.metadata as { media: { participant: unknown; metadata: Record<string, unknown> } }).media;
  assert.deepEqual(media.participant, { identity: "visitor-7" });
  assert.deepEqual(media.metadata.webTrack, {
    id: "mic-track", kind: "audio", label: "Built-in microphone", readyState: "live", enabled: true, muted: false,
    settings: { sampleRate: 48_000, channelCount: 1 }
  });
  assert.equal(media.metadata.page, "/checkout");
  const [committed] = await events(adapter, "realtime.turn.committed");
  assert.equal((committed?.data.metadata as { input: string }).input, "voice");
  assert.equal((await events(adapter, "realtime.turn.committed")).length, 1, "commitOnEnd: false left the screen frame to that commit");
});

test("createOmegaWebRealtimeTrackBinding hands a browser track to the room provider", async () => {
  const { createOmegaWebRealtimeTrackBinding } = await import("@omega/realtime-web-provider");
  const { createOmegaRoomRealtimeProvider } = await import("@omega/realtime-room-provider");
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["visitor-7"], agent });
  const mic = new FakeDomTrack("mic-track");
  createOmegaRoomRealtimeProvider().createBinding({ adapter, tracks: [createOmegaWebRealtimeTrackBinding({ track: mic })] });
  await mic.fire("frame", { data: words("hello") });
  const [event] = await events(adapter, "realtime.input.appended");
  assert.equal(event?.data.source, "transport");
  assert.equal(((event?.data.metadata as { media: { metadata: { webTrack: { label: string } } } }).media.metadata.webTrack.label), "Built-in microphone");
});
