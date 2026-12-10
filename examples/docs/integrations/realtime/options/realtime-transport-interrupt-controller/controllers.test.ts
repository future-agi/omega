// The controller fields, asserted on what `interrupt(context)` receives and on the interrupt result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter, type RealtimeTransportInterruptControllerContext } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";
import { FakeRoom } from "../../fake-room.ts";
import { bindPlayer } from "./controllers.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };

test("every controller runs, in order; only those with an id are listed in propagatedSinkIds", async () => {
  const lines: string[] = [];
  const room = new FakeRoom();
  const adapter = createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent, topic: "omega.realtime" });
  adapter.start();
  const binding = bindPlayer(adapter, (line) => lines.push(line));
  const result = await binding.interrupt("caller spoke");
  assert.deepEqual(lines, ["realtime.response.interrupted transport: caller spoke (agent-voice, call-7)", "captions cleared"]);
  assert.deepEqual(result.propagatedSinkIds, ["player"]);
  await room.send({ id: "c1", kind: "realtime.response.interrupt", reason: "barge-in" });
  assert.equal(lines[2], "realtime.response.interrupted transport: barge-in (agent-voice, call-7)", "the command reaches them too");
});

test("the context's metadata is the controller's, the binding's, and its peer and call", async () => {
  const seen: RealtimeTransportInterruptControllerContext[] = [];
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent });
  const binding = createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({
    adapter,
    metadata: { deployment: "blue" },
    interruptControllers: [{ id: "player", metadata: { device: "speaker" }, peer: { identity: "agent-voice" }, interrupt: (context) => { seen.push(context); } }]
  });
  await binding.interrupt({ reason: "stop", source: "user" });
  const metadata = seen[0]?.metadata as Record<string, unknown>;
  assert.deepEqual([metadata.device, metadata.deployment, metadata.peer], ["speaker", "blue", { identity: "agent-voice" }]);
  assert.equal(seen[0]?.options.source, "user", "a source you pass is kept");
});
