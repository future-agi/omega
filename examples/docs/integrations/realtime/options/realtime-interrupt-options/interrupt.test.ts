import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  buildRealtimeReplay,
  ProviderRegistry,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter
} from "@omega/core";
import { FakeRoom } from "../../fake-room.ts";
import { settle, withHangingModel } from "../../hanging-model.ts";
import { main } from "./interrupt.ts";

const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };
const runtime = () => new OmegaRuntime({ providers: new ProviderRegistry().register(createProviderFromModel(agent.model)) });

test("an interrupt aborts the running answer and records every option on realtime.response.interrupted", async () => {
  const { result, requests } = await withHangingModel(main);
  assert.equal(requests, 1, "the model call was in flight");
  assert.equal(result.outcome, "cancelled");
  const { turnId, ...recorded } = result.interrupted;
  assert.match(String(turnId), /^rt_turn/);
  assert.deepEqual(recorded, {
    source: "user",
    reason: "caller said stop",
    probability: 0.93,
    atOffsetMs: 1250,
    metadata: { detector: "client-vad" }
  });
  const kinds = result.events.map((event) => event.kind);
  assert.deepEqual(kinds.slice(-2), ["realtime.response.interrupted", "realtime.response.cancelled"]);
  const cancelled = result.events.at(-1)!;
  assert.equal(cancelled.data.interrupted, true);
  assert.equal(cancelled.data.error, "Realtime turn interrupted: caller said stop.");
  assert.equal(result.status, "active", "the session is ready for the next turn");
  const [turn] = buildRealtimeReplay(result.events).turns;
  const { timestamp, ...interruption } = turn!.interruptions[0]!;
  assert.ok(timestamp);
  assert.deepEqual(interruption, recorded, "the replay keeps the same five fields");
});

test("with no turn running, the interrupt is still recorded, with no turnId; a string is the reason", async () => {
  const session = new OmegaRealtimeSession({ agent });
  const event = await session.interrupt("barge-in");
  assert.deepEqual(event.data, { source: "manual", reason: "barge-in" });
  assert.equal(session.status, "interrupted");
});

test("over the data channel, a missing or unknown source is recorded as transport", async () => {
  const room = new FakeRoom();
  const adapter = createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent, topic: "omega.realtime" }).start();
  await room.send({ kind: "realtime.response.interrupt", reason: "a" });
  await room.send({ kind: "realtime.response.interrupt", reason: "b", source: "caller" });
  await room.send({ kind: "realtime.response.interrupt", reason: "c", source: "user", probability: 0.8, atOffsetMs: 300 });
  const recorded = (await adapter.bridge.session.events())
    .filter((event) => event.kind === "realtime.response.interrupted")
    .map((event) => [event.data.source, event.data.reason, event.data.probability ?? null, event.data.atOffsetMs ?? null]);
  assert.deepEqual(recorded, [["transport", "a", null, null], ["transport", "b", null, null], ["user", "c", 0.8, 300]]);
});

test("a detector interrupt records realtime.response.interrupted but calls neither the sinks nor onInterrupt", async () => {
  const stopped: string[] = [];
  const { result } = await withHangingModel(async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      agent,
      runtime: runtime(),
      topic: "omega.realtime",
      onInterrupt: () => { stopped.push("onInterrupt"); }
    }).start();
    adapter.addInterruptSink({ id: "speaker", interrupt: () => { stopped.push("speaker"); } });
    await room.send({ id: "a1", kind: "realtime.input.append", input: "Read me the policy." });
    const committing = room.send({ id: "c1", kind: "realtime.turn.commit" });
    await settle();
    await room.send({ id: "s1", kind: "realtime.turn.signal", signal: { kind: "speech", probability: 0.9, timestampMs: 820 } });
    await committing;
    return room.published;
  });
  const interrupted = result.find((m) => m.kind === "realtime.event" && m.event?.kind === "realtime.response.interrupted");
  assert.ok(interrupted, "the interrupt is published to the room");
  assert.equal(interrupted.event!.data.source, "transport");
  assert.equal(interrupted.event!.data.reason, "speaker_started_during_response");
  assert.equal(interrupted.event!.data.probability, 0.9);
  assert.equal(interrupted.event!.data.atOffsetMs, 820);
  assert.ok(result.some((m) => m.kind === "realtime.event" && m.event?.kind === "realtime.response.cancelled"));
  assert.deepEqual(stopped, [], "no sink and no onInterrupt ran");
});

test("over the data channel, the commit of an interrupted turn is answered with realtime.command.error", async () => {
  const { result } = await withHangingModel(async () => {
    const room = new FakeRoom();
    createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent, runtime: runtime(), topic: "omega.realtime" }).start();
    await room.send({ id: "a1", kind: "realtime.input.append", input: "Read me the policy." });
    const committing = room.send({ id: "c1", kind: "realtime.turn.commit" });
    await settle();
    await room.send({ id: "i1", kind: "realtime.response.interrupt", reason: "stop" });
    await committing;
    return room.published;
  });
  const answer = result.find((m) => m.requestId === "c1");
  assert.equal(answer?.kind, "realtime.command.error");
  assert.deepEqual(answer?.error, { code: "realtime_command_failed", message: "Realtime turn interrupted: stop." });
  assert.equal(result.some((m) => m.kind === "realtime.turn.result"), false);
});
