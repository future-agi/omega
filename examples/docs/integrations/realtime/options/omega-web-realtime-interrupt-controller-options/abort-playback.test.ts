// The web interrupt controller: the abort controller is aborted, then your callback runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaWebRealtimeProvider } from "@omega/realtime-web-provider";
import { FakeRoom } from "../../fake-room.ts";
import { speakerController } from "./abort-playback.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };

test("an interrupt aborts the controller before the callback runs, and marks the controller abortable", async () => {
  const playback = new AbortController();
  const log: string[] = [];
  const controller = speakerController(playback, log);
  assert.deepEqual(controller.metadata, { output: "speaker", webProvider: { abortable: true } });
  const binding = createOmegaWebRealtimeProvider().createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent }),
    interruptControllers: [controller]
  });
  const result = await binding.interrupt("visitor spoke");
  assert.equal(playback.signal.aborted, true);
  assert.deepEqual(log, ["aborted: true; reason: visitor spoke"]);
  assert.deepEqual(result.propagatedSinkIds, ["speaker"]);
});

test("the same AbortController stays aborted for every later interrupt", async () => {
  const playback = new AbortController();
  const log: string[] = [];
  const binding = createOmegaWebRealtimeProvider().createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent }),
    interruptControllers: [speakerController(playback, log)]
  });
  await binding.interrupt("first");
  const signal = playback.signal;
  await binding.interrupt("second");
  assert.equal(playback.signal, signal);
  assert.equal(signal.aborted, true);
  assert.deepEqual(log, ["aborted: true; reason: first", "aborted: true; reason: second"]);
});

test("without abortController or interrupt, the controller does nothing and reports abortable: false", async () => {
  const { createOmegaWebRealtimeInterruptController } = await import("@omega/realtime-web-provider");
  const controller = createOmegaWebRealtimeInterruptController({});
  assert.deepEqual(controller.metadata, { webProvider: { abortable: false } });
});
