// What a failing frame does. Bound straight onto a Node EventEmitter, the track's listener rejects with
// nobody to handle it, and the process ends (checked in a child process, since the test runner itself
// fails a test on an unhandled rejection). Through the relay of frame-errors.ts, the same failures reach
// the error handler and the process keeps running.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { FakeRoom, words } from "../../fake-room.ts";
import { bindGuarded } from "./frame-errors.ts";

const repo = fileURLToPath(new URL("../../../../../../", import.meta.url));
const unguarded = fileURLToPath(new URL("./unguarded-track.ts", import.meta.url));
const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };

function runUnguarded(mode: string) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", unguarded, mode], {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: 60_000
  });
}

/** Collects every error the handler receives; `next()` waits for the next one. */
function errorLog() {
  const seen: string[] = [];
  let wake: (() => void) | undefined;
  return {
    seen,
    onError: (error: Error) => { seen.push(error.message); wake?.(); },
    next: (count: number) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`expected ${count} error(s), saw ${seen.length}`)), 2_000);
      const check = () => { if (seen.length >= count) { clearTimeout(timer); resolve(); } };
      wake = check;
      check();
    })
  };
}

async function* recording(items: unknown[]) {
  for (const item of items) yield item;
}

test("unguarded: a frame with no data or url ends the process with an unhandled rejection", () => {
  const run = runUnguarded("bad-frame");
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Realtime room audio media frame requires data or url\./);
  assert.doesNotMatch(run.stdout, /still running/);
});

test("unguarded: a frame after a client's realtime.session.close ends the process too", () => {
  const run = runUnguarded("after-close");
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Realtime session rt_session\S* is closed\./);
  assert.doesNotMatch(run.stdout, /still running/);
});

test("guarded: both failures reach the error handler, and the session keeps working in between", async () => {
  const unhandled: unknown[] = [];
  const count = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", count);
  try {
    const room = new FakeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent, topic: "omega.realtime" });
    adapter.start();
    const mic = new EventEmitter();
    const log = errorLog();
    bindGuarded(adapter, mic, recording([]), log.onError);
    mic.emit("frame", { sequence: 1 });
    await log.next(1);
    assert.equal(log.seen[0], "Realtime room audio media frame requires data or url.");
    mic.emit("frame", { data: words("where is my order"), final: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(adapter.bridge.session.pendingInput.length, 1, "the next good frame is appended");
    await room.send({ id: "c1", kind: "realtime.session.close", reason: "caller left" });
    mic.emit("frame", { data: words("hello?") });
    await log.next(2);
    assert.match(log.seen[1] ?? "", /^Realtime session rt_session\S* is closed\.$/);
    mic.emit("ended");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(log.seen.length, 2, "a bare end event after close does not reject");
    const last = room.published.at(-1);
    assert.equal(last?.kind, "realtime.command.error");
    assert.equal(last?.error?.code, "realtime_command_failed");
    assert.match(String(last?.error?.message), /is closed\./);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", count);
  }
});

test("guarded: a frame source's bad item rejects closed, the handler gets it, and later items are not read", async () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent });
  const log = errorLog();
  const read: number[] = [];
  async function* items() {
    read.push(1);
    yield { sequence: 1 };
    read.push(2);
    yield { data: words("never read") };
  }
  bindGuarded(adapter, new EventEmitter(), items(), log.onError);
  await log.next(1);
  assert.equal(log.seen[0], "Realtime room audio media frame requires data or url.");
  assert.deepEqual(read, [1]);
  assert.equal(adapter.bridge.session.pendingInput.length, 0);
});

test("guarded: a frame source's item after the session closed rejects closed with the closed-session error", async () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent });
  const log = errorLog();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  async function* items() {
    await held;
    yield { data: words("after the close") };
  }
  bindGuarded(adapter, new EventEmitter(), items(), log.onError);
  await adapter.bridge.session.close("caller left");
  release();
  await log.next(1);
  assert.match(log.seen[0] ?? "", /^Realtime session rt_session\S* is closed\.$/);
});

test("hangUp stops the binding before closing, so a late frame reaches no listener", async () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent });
  const mic = new EventEmitter();
  const log = errorLog();
  const { relay, hangUp } = bindGuarded(adapter, mic, recording([]), log.onError);
  assert.deepEqual([relay.listenerCount("frame"), relay.listenerCount("ended")], [1, 1]);
  await hangUp("caller hung up");
  assert.equal(adapter.bridge.session.status, "closed");
  assert.deepEqual([relay.listenerCount("frame"), relay.listenerCount("ended")], [0, 0]);
  mic.emit("frame", { data: words("too late") });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(log.seen, []);
});
