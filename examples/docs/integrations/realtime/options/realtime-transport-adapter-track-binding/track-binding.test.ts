// The track options, asserted on what reaches the session: the pending input, the recorded events,
// and the messages the adapter publishes. No model is needed until a turn is committed; a commit on the
// default runtime records `realtime.turn.committed` and then fails at the model, which is enough here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter, type RealtimeEvent } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";
import { FakeRoom, FakeSdkTrack, words } from "../../fake-room.ts";
import { tagFrames } from "./frame-metadata.ts";
import { bindMicrophone } from "./track-events.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };
const newAdapter = (room = new FakeRoom()) => createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller", "caller-ana"], agent, topic: "omega.realtime" });
const events = async (adapter: ReturnType<typeof newAdapter>, kind: string): Promise<RealtimeEvent[]> =>
  (await adapter.bridge.session.events()).filter((event) => event.kind === kind);
type Media = { media: { participant: { identity: string; sid: string }; metadata?: Record<string, unknown> } };

test("frames arrive only on frameEventName; source and the participant are recorded", async () => {
  const adapter = newAdapter();
  const mic = new FakeSdkTrack("mic-1", "audio");
  bindMicrophone(adapter, mic);
  await mic.fire("frame", { data: words("ignored") });
  assert.equal(adapter.bridge.session.pendingInput.length, 0, "the default event name is not listened to");
  await mic.fire("audio-chunk", { data: words("where is"), final: false });
  const [part] = adapter.bridge.session.pendingInput;
  assert.equal(part?.type, "audio");
  const media = (part?.metadata as Media).media;
  assert.deepEqual(media.participant, { identity: "caller-ana", sid: "PA_ana" });
  const [appended] = await events(adapter, "realtime.input.appended");
  assert.equal(appended?.data.source, "user");
  await mic.fire("audio-chunk", words("raw bytes"));
  await mic.fire("audio-chunk", "cmF3IGJhc2U2NA==");
  assert.deepEqual(adapter.bridge.session.pendingInput.slice(1).map((p) => (p as { data?: string }).data), ["cmF3IGJ5dGVz", "cmF3IGJhc2U2NA=="], "raw bytes and a base64 string are frames too");
});

test("the ended event commits the pending frames, with commitMetadata, under commitOnFinalFrame", async () => {
  const adapter = newAdapter();
  const mic = new FakeSdkTrack("mic-1", "audio");
  bindMicrophone(adapter, mic);
  await mic.fire("audio-chunk", { data: words("where is my order"), final: false });
  await mic.fire("unpublished");
  const [committed] = await events(adapter, "realtime.turn.committed");
  const metadata = committed?.data.metadata as Record<string, unknown>;
  assert.equal(metadata.reason, "end of utterance");
  assert.equal(metadata.ended, true);
  assert.deepEqual(metadata.mediaTrack, { id: "mic-1", kind: "audio" });
  assert.deepEqual((metadata.roomProvider as { id: string }).id, "desk-room", "the binding's metadata is merged in");
});

test("a final frame commits; an end event after it commits nothing and publishes realtime.command.error", async () => {
  const room = new FakeRoom();
  const adapter = newAdapter(room);
  const mic = new FakeSdkTrack("mic-1", "audio");
  bindMicrophone(adapter, mic);
  await mic.fire("audio-chunk", { data: words("where is my order"), final: true });
  const committed = await events(adapter, "realtime.turn.committed");
  assert.equal(committed.length, 1);
  assert.equal((committed[0]?.data.metadata as Record<string, unknown>).ended, undefined);
  const errorsBefore = room.published.filter((m) => m.kind === "realtime.command.error").length;
  await mic.fire("unpublished");
  assert.equal((await events(adapter, "realtime.turn.committed")).length, 1);
  const errors = room.published.filter((m) => m.kind === "realtime.command.error").slice(errorsBefore);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.error?.code, "realtime_command_failed");
  assert.match(String(errors[0]?.error?.message), /Cannot commit an empty realtime turn/);
});

test("without commitOnFinalFrame, a final frame and the end event commit nothing", async () => {
  const adapter = newAdapter();
  const mic = new FakeSdkTrack("mic-1", "audio");
  createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({ adapter, tracks: [{ track: mic }] });
  assert.deepEqual([mic.listenerCount("frame"), mic.listenerCount("ended")], [1, 1], "the default names are frame and ended");
  await mic.fire("frame", { data: words("hello"), final: true });
  await mic.fire("ended");
  assert.equal((await events(adapter, "realtime.turn.committed")).length, 0);
  assert.equal(adapter.bridge.session.pendingInput.length, 1);
  const [appended] = await events(adapter, "realtime.input.appended");
  assert.equal(appended?.data.source, "transport", "source defaults to transport");
});

test("a track with no kind, given no kind option, makes createBinding throw", () => {
  const adapter = newAdapter();
  const unknownKind = new FakeSdkTrack("mystery");
  const provider = createOmegaRoomRealtimeProvider({ id: "desk-room" });
  assert.throws(
    () => provider.createBinding({ adapter, tracks: [{ track: unknownKind }] }),
    /Realtime media-track subscription requires an audio or video kind\./
  );
  assert.ok(provider.createBinding({ adapter, tracks: [{ track: unknownKind, kind: "video" }] }), "the kind option supplies it");
});

test("a frame with neither data nor url makes the track's listener reject", async () => {
  const adapter = newAdapter();
  const mic = new FakeSdkTrack("mic-1", "audio");
  bindMicrophone(adapter, mic);
  await assert.rejects(mic.fire("audio-chunk", { final: false }), /Realtime room audio media frame requires data or url\./);
});

test("through a binding, frameMetadata is replaced by the merged metadata; subscribeMediaTrack keeps it", async () => {
  const adapter = newAdapter();
  const bound = new FakeSdkTrack("bound-mic", "audio");
  const direct = new FakeSdkTrack("direct-mic", "audio");
  tagFrames(adapter, bound, direct);
  await bound.fire("frame", { data: words("one") });
  await direct.fire("frame", { data: words("two") });
  const [viaBinding, viaAdapter] = adapter.bridge.session.pendingInput.map((part) => (part.metadata as Media).media.metadata);
  assert.equal(viaBinding?.codec, undefined, "frameMetadata was dropped");
  assert.equal(viaBinding?.lane, "billing");
  assert.equal(viaBinding?.deployment, "blue");
  assert.ok(viaBinding?.roomProvider, "the provider's binding metadata rides on every frame");
  assert.deepEqual(viaAdapter, { codec: "opus" });
  const appended = await events(adapter, "realtime.input.appended");
  assert.equal((appended[1]?.data.metadata as Record<string, unknown>).lane, "billing", "metadata is recorded on the append");
});

test("a track with neither on nor addEventListener makes createBinding throw", () => {
  const provider = createOmegaRoomRealtimeProvider({ id: "desk-room" });
  assert.throws(
    () => provider.createBinding({ adapter: newAdapter(), tracks: [{ track: { id: "silent", kind: "audio" } }] }),
    /Realtime media track does not support frame listeners\./
  );
});
