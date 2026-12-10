// The frame-source options, asserted on the session: what each chunk appends, when the end commits,
// and what a stopped or failing source does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter, type RealtimeEvent } from "@omega/core";
import { FakeRoom, words } from "../../fake-room.ts";
import { playVoicemail } from "./voicemail.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };
const newAdapter = () => createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller", "caller-ana"], agent });
const events = async (adapter: ReturnType<typeof newAdapter>, kind: string): Promise<RealtimeEvent[]> =>
  (await adapter.bridge.session.events()).filter((event) => event.kind === kind);

test("each chunk is appended as the peer's audio, and the end of the source commits one turn with commitMetadata", async () => {
  const adapter = newAdapter();
  const { finished } = playVoicemail(adapter, [words("hi, it's Ana,"), words("call me back")]);
  await finished;
  const appended = await events(adapter, "realtime.input.appended");
  assert.equal(appended.length, 2);
  const media = (appended[0]?.data.metadata as { media: { participant: { identity: string }; sequence: number; mimeType: string } }).media;
  assert.deepEqual([media.participant.identity, media.sequence, media.mimeType], ["caller-ana", 1, "audio/pcm"]);
  const committed = await events(adapter, "realtime.turn.committed");
  assert.equal(committed.length, 1);
  const metadata = committed[0]?.data.metadata as Record<string, unknown>;
  assert.deepEqual([metadata.from, metadata.ended], ["voicemail", true]);
  assert.equal((committed[0]?.data.inputParts as unknown[]).length, 2, "both chunks are one turn");
});

test("commitOnEnd commits nothing when the source ends with nothing pending", async () => {
  const adapter = newAdapter();
  await playVoicemail(adapter, []).finished;
  assert.equal((await events(adapter, "realtime.turn.committed")).length, 0);
});

test("a source stopped before its end does not commit, and its frames stay pending", async () => {
  const adapter = newAdapter();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let sent = false;
  const frames = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (!sent) { sent = true; return { done: false, value: { data: words("hello") } }; }
          await held;
          return { done: true, value: undefined };
        },
        async return() { return { done: true, value: undefined }; }
      };
    }
  };
  const subscription = adapter.subscribeMediaFrameSource({ frames, kind: "audio", commitOnEnd: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  subscription.stop();
  release();
  await subscription.closed;
  assert.equal((await events(adapter, "realtime.turn.committed")).length, 0);
  assert.equal(adapter.bridge.session.pendingInput.length, 1);
});

test("an item's own kind wins over the source's, and a readable stream works like an async iterable", async () => {
  const adapter = newAdapter();
  const items = [{ kind: "video", url: "https://cdn.example.com/clip.mp4", mimeType: "video/mp4" }, "aGVsbG8="];
  let index = 0;
  const stream = { getReader: () => ({ read: async () => (index < items.length ? { value: items[index++] } : { done: true }) }) };
  await adapter.subscribeMediaFrameSource({ frames: stream, kind: "audio" }).closed;
  assert.deepEqual(adapter.bridge.session.pendingInput.map((part) => part.type), ["video", "audio"]);
  const [, bare] = adapter.bridge.session.pendingInput;
  assert.equal((bare as { data?: string }).data, "aGVsbG8=", "a bare string item is the frame's data, as is");
});

test("an item with neither data nor url rejects the subscription's closed promise", async () => {
  const adapter = newAdapter();
  async function* broken() { yield { sequence: 1 }; }
  await assert.rejects(
    adapter.subscribeMediaFrameSource({ frames: broken(), kind: "audio" }).closed,
    /Realtime room audio media frame requires data or url\./
  );
});
