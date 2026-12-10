// Track subscription options: the event names, kind, participant (over the event's own), the
// append source and metadata, frame metadata under the frame's own, and the final-frame commit with
// its metadata. Also: participantIdentity wins over participant, a track with no kind throws, the
// end event commits only under commitOnFinalFrame, and a frame with no bytes rejects the listener.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter, type JsonObject } from "@omega/core";
import { SdkTrack, bytes, quietRoom } from "./sdk.ts";
import { main as output } from "./track-output.ts";
import { listen, main } from "./track.ts";

const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };
const kinds = async (adapter: { bridge: { session: { events(): Promise<{ kind: string }[]> } } }) =>
  (await adapter.bridge.session.events()).map((event) => event.kind);

test("track subscription options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "appended: source user, lane billing, speaker caller-ana, frame {\"codec\":\"pcm\",\"sampleRate\":48000}, final false",
    "appended: source user, lane billing, speaker caller-ana, frame {\"codec\":\"opus\",\"sampleRate\":48000}, final true",
    "committed: 2 parts, reason \"end of utterance\", track mic-1, speaker caller-ana",
    "after stop: 0 listeners"
  ]);
});

test("participantIdentity wins over participant; a track with no kind throws", () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: quietRoom(), allowedParticipantIdentities: ["caller"], agent });
  const mic = new SdkTrack("mic-2");
  const subscription = adapter.subscribeMediaTrack({
    track: mic as never,
    kind: "audio",
    participant: { identity: "caller-ana" },
    participantIdentity: "caller-bob"
  });
  assert.equal(subscription.participantIdentity, "caller-bob");
  assert.equal(mic.listenerCount("frame"), 1, "frame and ended are the default event names");
  assert.equal(mic.listenerCount("ended"), 1);
  assert.throws(() => adapter.subscribeMediaTrack({ track: new SdkTrack("mic-3") as never }),
    /requires an audio or video kind/);
});

test("the end event commits only with commitOnFinalFrame; a frame with no bytes rejects", async () => {
  const plain = createRealtimeRoomDataChannelAdapter({ room: quietRoom(), allowedParticipantIdentities: ["caller"], agent });
  const quiet = new SdkTrack("mic-4");
  plain.subscribeMediaTrack({ track: quiet as never, kind: "audio" });
  await quiet.emit("frame", { data: bytes("hello"), final: true });
  await quiet.emit("ended");
  assert.ok(!(await kinds(plain)).includes("realtime.turn.committed"), "no commit without commitOnFinalFrame");
  const appended = (await plain.bridge.session.events()).find((event) => event.kind === "realtime.input.appended");
  assert.equal(appended?.data.source, "transport", "source defaults to transport");

  const committing = createRealtimeRoomDataChannelAdapter({ room: quietRoom(), allowedParticipantIdentities: ["caller"], agent });
  const mic = new SdkTrack("mic-5");
  committing.subscribeMediaTrack({ track: mic as never, kind: "audio", commitOnFinalFrame: true });
  await mic.emit("frame", { data: bytes("hello") });
  await mic.emit("ended");
  const commit = (await committing.bridge.session.events()).find((event) => event.kind === "realtime.turn.committed");
  assert.equal((commit?.data.metadata as JsonObject).ended, true);

  await assert.rejects(mic.emit("frame", { metadata: { note: "no bytes" } }), /media frame requires data or url/);
});

test("the example's main subscribes", async () => {
  const { subscription } = await main();
  assert.equal(subscription.kind, "audio");
  assert.equal(subscription.participantIdentity, "caller-ana");
  const again = listen(quietRoom(), new SdkTrack("mic-6") as never);
  again.subscription.stop();
});
