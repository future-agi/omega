import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRealtimeSession,
  createRealtimeRoomDataChannelAdapter,
  evaluateRealtimeTurnSignal,
  type RealtimeTurnSignal
} from "@omega/core";
import { FakeRoom } from "../../fake-room.ts";
import { main } from "./signals.ts";

const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };

test("only the final transcript is appended; partials, custom signals and speech in manual mode do nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { pending, events } = await main();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "speech             t=0   nothing",
    "transcript.partial t=1   nothing",
    "transcript.final   t=2   append_transcript",
    "custom             t=40  nothing"
  ]);
  assert.deepEqual(pending.map((part) => (part.type === "text" ? part.text : part.type)), ["Book a table."]);
  const appended = events.find((event) => event.kind === "realtime.input.appended")!;
  assert.equal(appended.data.source, "transport");
});

test("the session clamps probability and durationMs, fills in timestampMs, and records source and metadata", async (t) => {
  t.mock.method(console, "log", () => {});
  const { events } = await main();
  const recorded = events.filter((event) => event.kind === "realtime.turn.signal").map((event) => event.data.signal);
  assert.deepEqual(recorded[0], { kind: "speech", timestampMs: 0, source: "silero-vad", probability: 1, durationMs: 320 });
  assert.deepEqual(recorded[1], { kind: "transcript.partial", timestampMs: 1, source: "deepgram", text: "Book a", final: true });
  assert.deepEqual(recorded[3], { kind: "custom", timestampMs: 40, metadata: { event: "dtmf", digit: "1" } });

  const session = new OmegaRealtimeSession({ agent });
  const { signal } = await session.observeTurnSignal({ kind: "silence", durationMs: -5, audioLevel: -0.2 });
  assert.deepEqual(signal, { kind: "silence", timestampMs: 0, audioLevel: 0, durationMs: 0 });
});

test("final, durationMs, source and metadata change no decision", () => {
  const context = { turnHandling: { turnDetection: { mode: "stt" as const } }, pendingInputCount: 0 };
  const bare: RealtimeTurnSignal = { kind: "transcript.partial", text: "Book a table." };
  const decorated: RealtimeTurnSignal = { ...bare, final: true, durationMs: 900, source: "stt", metadata: { a: 1 } };
  assert.deepEqual(evaluateRealtimeTurnSignal(decorated, context).actions, []);
  assert.deepEqual(evaluateRealtimeTurnSignal(bare, context).actions, []);
  const final = evaluateRealtimeTurnSignal({ kind: "transcript.final", text: "Book a table.", final: false }, context);
  assert.deepEqual(final.actions.map((action) => action.kind), ["append_transcript", "commit_turn"]);
});

test("any signal, a partial transcript included, commits a vad turn past maxTurnMs", () => {
  const turnHandling = { turnDetection: { mode: "vad" as const, maxTurnMs: 5_000 } };
  const first = evaluateRealtimeTurnSignal({ kind: "speech", timestampMs: 0 }, { turnHandling, pendingInputCount: 1 });
  const partial = evaluateRealtimeTurnSignal(
    { kind: "transcript.partial", text: "and then", timestampMs: 6_000 },
    { turnHandling, pendingInputCount: 1, state: first.state }
  );
  assert.deepEqual(partial.actions.map((action) => [action.kind, action.reason]), [["commit_turn", "max_turn_age"]]);
});

test("an interruption signal counts as speech, and interrupts a running answer above the threshold", () => {
  const turnHandling = { turnDetection: { mode: "vad" as const } };
  const quiet = evaluateRealtimeTurnSignal({ kind: "interruption", timestampMs: 0 }, { turnHandling });
  assert.equal(quiet.evidence.isSpeech, true);
  assert.equal(quiet.state.speechStartedAtMs, 0);
  const running = { turnHandling, activeResponse: true };
  assert.deepEqual(evaluateRealtimeTurnSignal({ kind: "interruption" }, running).actions, [], "no probability, no interrupt");
  const loud = evaluateRealtimeTurnSignal({ kind: "interruption", probability: 0.8 }, running);
  assert.deepEqual(loud.actions.map((action) => action.kind), ["interrupt_response"]);
});

test("evaluateRealtimeTurnSignal on its own reuses the previous time; a session adds 1", async () => {
  const first = evaluateRealtimeTurnSignal({ kind: "speech", timestampMs: 700 });
  const second = evaluateRealtimeTurnSignal({ kind: "speech" }, { state: first.state });
  assert.equal(second.state.lastSignalAtMs, 700);
  const session = new OmegaRealtimeSession({ agent });
  await session.observeTurnSignal({ kind: "speech", timestampMs: 700 });
  assert.equal((await session.observeTurnSignal({ kind: "speech" })).signal.timestampMs, 701);
});

test("without timestamps, a session counts 1 ms per signal, so four vad signals commit nothing", async () => {
  const session = new OmegaRealtimeSession({ agent, turnHandling: { turnDetection: { mode: "vad" } } });
  await session.appendInput("pending");
  const actions: string[] = [];
  for (const kind of ["speech", "speech", "silence", "silence"] as const) {
    actions.push(...(await session.observeTurnSignal({ kind })).evaluation.actions.map((action) => action.kind));
  }
  assert.deepEqual(actions, []);
  assert.equal(session.pendingInput.length, 1, "nothing was committed");
});

test("over the data channel, the signal's own fields win over the flat ones on the command", async () => {
  const room = new FakeRoom();
  const adapter = createRealtimeRoomDataChannelAdapter({ room, allowedParticipantIdentities: ["caller"], agent, topic: "omega.realtime" }).start();
  await room.send({
    kind: "realtime.turn.signal",
    signal: { kind: "speech", probability: 0.9 },
    signalKind: "silence",
    probability: 0.1,
    timestampMs: 250,
    source: "vad"
  });
  await room.send({ id: "bad", kind: "realtime.turn.signal", signalKind: "shout" as never });
  const recorded = (await adapter.bridge.session.events()).find((e) => e.kind === "realtime.turn.signal")!.data.signal;
  assert.deepEqual(
    { ...(recorded as Record<string, unknown>), metadata: undefined },
    { kind: "speech", probability: 0.9, timestampMs: 250, source: "vad", metadata: undefined }
  );
  const error = room.published.find((m) => m.requestId === "bad");
  assert.deepEqual(error?.error, { code: "realtime_command_failed", message: "Realtime turn.signal requires signal.kind or signalKind." });
});
