// Frame source options: an item's own kind and metadata win over the options, the track and
// participant options apply to every item, and commitOnEnd commits once at the end. Also: an item
// with no bytes or url rejects `closed` and stops the reading, commitOnEnd with nothing pending
// commits nothing, and stop() ends the reading without a commit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { playVoicemail, main } from "./frame-source.ts";
import { main as output } from "./frame-source-output.ts";
import { bytes, quietRoom } from "./sdk.ts";

const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };
const fresh = () => createRealtimeRoomDataChannelAdapter({ room: quietRoom(), allowedParticipantIdentities: ["caller", "caller-ana"], agent });
const kinds = async (adapter: ReturnType<typeof fresh>) =>
  (await adapter.bridge.session.events()).map((event) => event.kind);

test("frame source subscription options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "appended audio: track voicemail-7, speaker caller-ana, frame {\"mailbox\":\"billing\"}",
    "appended audio: track voicemail-7, speaker caller-ana, frame {\"mailbox\":\"support\"}",
    "appended video: track voicemail-7, speaker caller-ana, frame {\"mailbox\":\"support\"}",
    "committed: 3 parts, reason \"voicemail ended\", ended true"
  ]);
});

test("a bad item rejects closed and stops reading; empty and stopped sources commit nothing", async () => {
  const adapter = fresh();
  let readAfter = false;
  async function* broken() {
    yield { data: bytes("one") };
    yield { sequence: 2 };
    readAfter = true;
    yield { data: bytes("three") };
  }
  await assert.rejects(playVoicemail(adapter, broken()), /media frame requires data or url/);
  assert.equal(readAfter, false);
  assert.ok(!(await kinds(adapter)).includes("realtime.turn.committed"));

  const empty = fresh();
  async function* nothing() {}
  await playVoicemail(empty, nothing());
  assert.ok(!(await kinds(empty)).includes("realtime.turn.committed"), "nothing pending, no commit");

  const stopped = fresh();
  let release: () => void = () => {};
  async function* slow() {
    yield { data: bytes("one") };
    await new Promise<void>((resolve) => { release = resolve; });
    yield { data: bytes("two") };
  }
  const subscription = stopped.subscribeMediaFrameSource({ frames: slow(), kind: "audio", commitOnEnd: true });
  await new Promise((resolve) => setImmediate(resolve));
  subscription.stop();
  release();
  await subscription.closed;
  assert.ok(!(await kinds(stopped)).includes("realtime.turn.committed"), "stopped: no commit on end");
});

test("the example's main plays a recording", async () => {
  const adapter = await main();
  assert.ok((await kinds(adapter)).includes("realtime.turn.committed"));
});
