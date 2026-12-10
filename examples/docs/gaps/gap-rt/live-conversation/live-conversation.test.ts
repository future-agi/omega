import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createDeepVoicePipeline,
  createLiveConversation,
  createLoopbackRealtimeTransportPair,
  createRealtimeLatencyGovernor,
  createSemanticMediaPlane,
  scoreMediaQuality,
  type AgentTurnContext,
  type InteractionParticipant,
  type OmegaSpeechProvider
} from "@omega/core";
import { MODEL, deskModel, main as bargeInOutput } from "./barge-in-output.ts";
import { main as bargeIn } from "./barge-in.ts";
import { MODELS, main as deepVoiceOutput, storeModel } from "./deep-voice-output.ts";
import { main as deepVoice } from "./deep-voice.ts";
import { main as governor } from "./governor.ts";
import { main as semanticPlane } from "./semantic-plane.ts";
import { main as smallest } from "./smallest.ts";
import { main as turnSignal } from "./turn-signal.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => c.arguments[0]);
const member = (id: string, kind: "human" | "agent", canSpeak = true): InteractionParticipant => ({
  id,
  kind,
  displayName: id,
  permissions: { canSpeak, canHear: true, canAddress: true }
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("smallest: the answer started on the partial is committed and goes out over the transport", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await smallest();
  assert.deepEqual(lines(log), [
    "speculation_begun",
    "speculation_committed",
    "turn_committed",
    "phone heard: We open at nine. (You asked: When do you open)"
  ]);
});

test("barge-in: the supervisor interrupts, the caller's turn is cancelled, the correction is answered", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await bargeInOutput();
  assert.deepEqual(lines(log), [
    "caller hears (audio tts-1, 53 bytes): Order 88 is cancelled and the refund has been issued.",
    "supervisor hears (audio tts-1, 53 bytes): Order 88 is cancelled and the refund has been issued.",
    "events: speculation_begun, barge_in, speculation_rolled_back, speculation_begun, speculation_committed, turn_committed, latency_decision",
    "latency: DEGRADE, llm 700 ms over 600 ms",
    "next turn should use: groq:openai/gpt-oss-120b",
    "on the line: Order 88 is cancelled and the refund has been issued.",
    "turn 1: interrupted",
    "turn 2: Order 88 is cancelled and the refund has been issued.",
    "speculations: 2 begun, 1 committed, 1 rolled back",
    "barge-ins handled: 1 of 1"
  ]);
  assert.equal(requests.length, 3, "the held request for the caller, then a tool call and an answer");
  assert.match(requests[0]!.view.messages.at(-1)!.text, /Where is order 88/);
  assert.match(requests[1]!.view.messages.at(-1)!.text, /Order 88 was cancelled this morning\. Confirm the refund\./);
  assert.match(requests[2]!.view.toolResults[0]!.output, /"refund":"issued"/);
  assert.equal(result.replay.turns[0]!.responseCancelledAt !== undefined, true, "turn 1 ended as cancelled");
  assert.deepEqual([...result.spoken.keys()], ["tts-1"], "only the answered turn was spoken");
  assert.equal(
    new TextDecoder().decode(result.spoken.get("tts-1")),
    "Order 88 is cancelled and the refund has been issued.",
    "the stand-in audio API returns the answer's own bytes, and the listener can look them up"
  );
  assert.equal(result.quality.latency.degrade, 1);
  assert.equal(result.quality.turnTakingFairness.fairness, null, "one agent commits every turn, so fairness is undefined");
  assert.equal(typeof deskModel, "function");
  assert.equal(MODEL, "openai:gpt-4o-mini");
  assert.equal(typeof bargeIn, "function");
});

test("deep voice: turn 1 commits early and is slow, so turn 2 runs on the degrade model and rolls back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await deepVoiceOutput();
  assert.deepEqual(lines(log), [
    "turn 1 on openai:gpt-4o-mini: committed, effective latency -700 ms",
    "  said: We close at eight tonight. to caller, partner",
    "  latency: DEGRADE (llm took 600 ms); next turn degraded: true",
    "turn 2 on groq:openai/gpt-oss-120b: rolled_back",
    "  said: (nothing) to nobody",
    "  latency: PASS; next turn degraded: false"
  ]);
  assert.deepEqual(requests.map((r) => r.modelId), MODELS);
  assert.equal(result.first.committedFrame?.fidelity, "audio");
  assert.equal(result.second.preRolledResponse, "Yes, bring the receipt and the item.", "the pre-rolled answer is kept on the result, not said");
  assert.deepEqual(result.first.samples.map((s) => s.stage), ["llm", "tts"], "only llm and tts are measured");
  assert.equal(typeof storeModel, "function");
  assert.equal(typeof deepVoice, "function");
});

test("semantic plane: fidelity follows the need within the budget; speculation commits or rolls back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plane, kept } = await semanticPlane();
  assert.deepEqual(lines(log), [
    "intent only: semantic; at most cost 2: semantic",
    "tone of voice: prosody; at most cost 2: prosody",
    "captions: transcript; at most cost 2: prosody",
    "call recording: audio; at most cost 2: prosody",
    "desk-f1: prosody, intent refund, energy 0.9",
    "spec-3xo-a: committed, effective latency -350 ms",
    "spec-3uw-b: rolled_back"
  ]);
  assert.throws(() => plane.resolveSpeculation(kept, { actualEndAt: 1, predictionHeld: true }), /already resolved/);
  assert.throws(() => plane.produceFrame("x", "end", {}), /is closed; cannot produce frames/);
  const [transport] = createLoopbackRealtimeTransportPair();
  const open = createSemanticMediaPlane({ transport, sessionId: "p" });
  const both = open.produceFrame("hi", "end", { needsTranscript: true, needsProsody: true }, { prosody: { pitch: 1, rate: 1, energy: 1 } });
  assert.equal(both.fidelity, "transcript");
  assert.equal(both.prosody, undefined, "a transcript frame drops prosody even when both were needed");
  const semantic = open.produceFrame("secret words", "end", { meaningOnly: true });
  assert.equal(semantic.fidelity, "semantic");
  assert.equal(semantic.partialTranscript, "secret words", "the transcript rides on every frame, whatever the fidelity");
  const pending = open.beginSpeculation({ partialInput: "x", predictedEndAt: 1, idFactory: () => "z" });
  open.close();
  assert.equal(pending.status, "speculating", "close() does not resolve a speculation it handed out");
});

test("governor: PASS, DEGRADE on a stage cap, BREACH over the total; a non-positive budget throws", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await governor();
  assert.deepEqual(lines(log), [
    "quick answer: PASS at 1010 ms",
    "slow model: DEGRADE at 1200 ms, llm 820/700 ms, next: groq:openai/gpt-oss-120b",
    "slow everything: BREACH at 1450 ms, stt 420/300 ms, next: groq:openai/gpt-oss-120b"
  ]);
  assert.throws(() => createRealtimeLatencyGovernor({ mouthToEarMs: 0 }), /mouthToEarMs must be > 0, got 0/);
});

test("turn signal: speech then silence commits in vad mode; loud audio during an answer interrupts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await turnSignal();
  assert.deepEqual(lines(log), [
    "t=0 level 0.8: -",
    "t=150 level 0.9: -",
    "t=300 level 0.85: -",
    "t=450 level 0.1: -",
    "t=900 level 0.05: commit_turn (speech_then_silence)",
    "while answering, level 0.8: interrupt_response"
  ]);
});

function conversationFor(options: {
  agentTurn: (context: AgentTurnContext) => { text: string } | Promise<{ text: string }>;
  deskCanSpeak?: boolean;
  deliveryQueueCapacity?: number;
  humanEndpoint?: (id: string) => Promise<void> | void;
}) {
  const [agentSide, line] = createLoopbackRealtimeTransportPair();
  const heard: string[] = [];
  line.onReceive((frame) => heard.push(new TextDecoder().decode(frame.data)));
  void line.negotiate({});
  const conversation = createLiveConversation({
    transport: agentSide,
    agentId: "desk",
    agentTurn: options.agentTurn,
    participants: [member("caller", "human"), member("supervisor", "human"), member("desk", "agent", options.deskCanSpeak ?? true)],
    conversationId: "test",
    ...(options.deliveryQueueCapacity !== undefined ? { deliveryQueueCapacity: options.deliveryQueueCapacity } : {}),
    ...(options.humanEndpoint !== undefined ? { humanEndpoint: options.humanEndpoint } : {})
  });
  return { conversation, heard };
}

test("failure: late signals are dropped; a muted agent is blocked; no connect means no bytes", async () => {
  const { conversation, heard } = conversationFor({ agentTurn: ({ input }) => ({ text: `re: ${input}` }), deskCanSpeak: false });
  await conversation.connect();
  await conversation.ingestSignal({ fromId: "caller", sequence: 2, signal: { kind: "transcript.partial", text: "hello" } });
  const late = await conversation.ingestSignal({ fromId: "caller", sequence: 2, signal: { kind: "transcript.partial", text: "stale" } });
  assert.deepEqual(late, { accepted: false, actions: [], droppedReason: "out_of_order" });
  await conversation.ingestSignal({ fromId: "caller", sequence: 3, signal: { kind: "manual.commit" } });
  await tick();
  const types = conversation.events().map((e) => e.type);
  assert.deepEqual(types, ["speculation_begun", "late_frame_dropped", "speculation_committed", "permission_blocked"]);
  assert.deepEqual(heard, [], "the muted agent's answer reaches nobody");

  const unconnected = conversationFor({ agentTurn: () => ({ text: "hi" }) });
  await unconnected.conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "hi" } });
  await unconnected.conversation.ingestSignal({ fromId: "caller", sequence: 2, signal: { kind: "manual.commit" } });
  await tick();
  assert.deepEqual(unconnected.conversation.events().map((e) => e.type), ["speculation_begun", "speculation_committed", "transport_not_connected", "turn_committed"]);
  assert.deepEqual(unconnected.heard, []);
});

test("failure: a throwing agent turn is rolled back; a throwing endpoint is surfaced; a full queue drops the oldest", async () => {
  const thrower = conversationFor({ agentTurn: () => { throw new Error("model down"); } });
  await thrower.conversation.connect();
  await thrower.conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "hi" } });
  const kinds = thrower.conversation.events().map((e) => (e.type === "speculation_rolled_back" ? `${e.type}:${e.reason}` : e.type));
  assert.deepEqual(kinds, ["speculation_begun", "endpoint_error", "speculation_rolled_back:agent_turn_threw"]);

  const slow = conversationFor({
    agentTurn: ({ input }) => ({ text: input }),
    deliveryQueueCapacity: 1,
    humanEndpoint: async (id) => {
      if (id === "caller") throw new Error("speaker unplugged");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  await slow.conversation.connect();
  for (let turn = 0; turn < 3; turn += 1) {
    await slow.conversation.ingestSignal({ fromId: "caller", sequence: turn * 2 + 1, signal: { kind: "transcript.partial", text: `q${turn}` } });
    await slow.conversation.ingestSignal({ fromId: "caller", sequence: turn * 2 + 2, signal: { kind: "manual.commit" } });
  }
  await slow.conversation.flush();
  const types = slow.conversation.events().map((e) => e.type);
  assert.ok(types.includes("endpoint_error"), "the caller's broken speaker is surfaced, not thrown");
  assert.ok(types.includes("backpressure"), "the supervisor's slow queue drops its oldest frame");
  assert.equal(types.filter((type) => type === "turn_committed").length, 3, "delivery to others is not stalled");
});

test("limit: the speculative answer uses the first partial only, and each signal's text is appended", async () => {
  const inputs: string[] = [];
  const { conversation } = conversationFor({ agentTurn: ({ input }) => { inputs.push(input); return { text: "ok" }; } });
  await conversation.connect();
  await conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "Where is" } });
  await conversation.ingestSignal({ fromId: "caller", sequence: 2, signal: { kind: "transcript.partial", text: "Where is order 88" } });
  await conversation.ingestSignal({ fromId: "caller", sequence: 3, signal: { kind: "manual.commit" } });
  assert.deepEqual(inputs, ["Where is"], "one agent turn, frozen at the first partial");

  const finals: string[] = [];
  const cumulative = conversationFor({ agentTurn: ({ input }) => { finals.push(input); return { text: "ok" }; } });
  await cumulative.conversation.connect();
  await cumulative.conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.final", text: "Where is" } });
  await cumulative.conversation.ingestSignal({ fromId: "caller", sequence: 2, signal: { kind: "transcript.final", text: "Where is order 88" } });
  await cumulative.conversation.ingestSignal({ fromId: "caller", sequence: 3, signal: { kind: "manual.commit" } });
  assert.deepEqual(finals, ["Where is Where is order 88"], "cumulative STT text is appended, so it repeats");
});

test("limit: the same caller cannot barge in; only another participant's speech interrupts", async () => {
  let release: () => void = () => {};
  const { conversation } = conversationFor({
    agentTurn: () => new Promise((resolve) => { release = () => resolve({ text: "answer" }); })
  });
  await conversation.connect();
  const asking = conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "hi" } });
  await tick();
  const same = await conversation.ingestSignal({ fromId: "caller", sequence: 2, signal: { kind: "speech", probability: 0.99 } });
  assert.deepEqual(same.actions, [], "no interrupt_response for the speaker the agent is answering");
  const quiet = await conversation.ingestSignal({ fromId: "supervisor", sequence: 1, signal: { kind: "speech" } });
  assert.deepEqual(quiet.actions, [], "a speech signal with no probability never interrupts");
  release();
  await asking;
  assert.ok(!conversation.events().some((e) => e.type === "barge_in"));
});

test("limit: a turn handler that throws after a barge-in rolls back the next speaker's speculation", async () => {
  let fail: () => void = () => {};
  const inputs: string[] = [];
  const { conversation } = conversationFor({
    agentTurn: ({ input }) => {
      inputs.push(input);
      if (input === "first") return new Promise((_resolve, reject) => { fail = () => reject(new Error("aborted")); });
      return { text: `re: ${input}` };
    }
  });
  await conversation.connect();
  const asking = conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "first" } });
  await tick();
  await conversation.ingestSignal({ fromId: "supervisor", sequence: 1, signal: { kind: "speech", probability: 0.9 } });
  await conversation.ingestSignal({ fromId: "supervisor", sequence: 2, signal: { kind: "transcript.partial", text: "second" } });
  fail();
  await asking;
  await conversation.ingestSignal({ fromId: "supervisor", sequence: 3, signal: { kind: "manual.commit" } });
  const rolled = conversation.events().flatMap((e) => (e.type === "speculation_rolled_back" ? [e.reason] : []));
  assert.deepEqual(rolled, ["barge_in", "agent_turn_threw"], "the supervisor's speculation is rolled back by the caller's handler");
  assert.deepEqual(inputs, ["first", "second", "second"], "so the supervisor's turn runs a second time, not speculatively");
});

test("deep voice: finalize with nothing in flight throws; a closed pipeline refuses work", async () => {
  const [agentSide] = createLoopbackRealtimeTransportPair();
  const speech = { id: "s", transcribe: async () => ({ text: "" }), synthesize: async () => ({ audio: new Uint8Array(1), format: "wav", contentType: "audio/wav" }) } as unknown as OmegaSpeechProvider;
  const pipeline = createDeepVoicePipeline({
    speech,
    run: async () => "ok",
    transport: agentSide,
    latencySlo: { mouthToEarMs: 1_000 },
    agentId: "store",
    sessionId: "p1",
    participants: [member("caller", "human"), member("store", "agent")]
  });
  await assert.rejects(pipeline.finalize({ text: "x", actualEndAt: 1 }), /finalize called with no in-flight speculation/);
  await pipeline.speculate({ text: "What", predictedEndAt: 1 });
  const exact = await pipeline.finalize({ text: "What time", actualEndAt: 2 });
  assert.equal(exact.status, "committed", "commitOnPrefix (default true): the final only has to start with the partial");
  pipeline.close();
  await assert.rejects(pipeline.speculate({ text: "x", predictedEndAt: 1 }), /DeepVoicePipeline "p1" is closed\./);
  assert.equal(scoreMediaQuality([]).speculationHitRate.hitRate, null);
});

test("limit: at the default need, the frame a person receives has the transcript and no audio reference", async () => {
  const frames: { fidelity: string; ref: string | undefined }[] = [];
  const [agentSide, line] = createLoopbackRealtimeTransportPair();
  await line.negotiate({});
  const conversation = createLiveConversation({
    transport: agentSide,
    agentId: "desk",
    conversationId: "default-need",
    participants: [member("caller", "human"), member("desk", "agent")],
    agentTurn: () => ({ text: "hello", audioAttachmentRef: "tts-1" }),
    humanEndpoint: (_id, frame) => { frames.push({ fidelity: frame.fidelity, ref: frame.audioAttachmentRef }); }
  });
  await conversation.connect();
  await conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "hi" } });
  await conversation.ingestSignal({ fromId: "caller", sequence: 2, signal: { kind: "manual.commit" } });
  await conversation.flush();
  assert.deepEqual(frames, [{ fidelity: "transcript", ref: undefined }], "the ref is dropped below audio fidelity");
});

test("methods: connect is idempotent, on() unsubscribes, the floor follows a barge-in, close() rolls back and leaves the transport open", async () => {
  const [agentSide, line] = createLoopbackRealtimeTransportPair();
  const got: string[] = [];
  line.onReceive((frame) => got.push(new TextDecoder().decode(frame.data)));
  await line.negotiate({});
  let release: () => void = () => {};
  const conversation = createLiveConversation({
    transport: agentSide,
    agentId: "desk",
    conversationId: "methods",
    participants: [member("caller", "human"), member("supervisor", "human"), member("desk", "agent")],
    agentTurn: ({ speakerId }) => speakerId === "caller"
      ? new Promise((resolve) => { release = () => resolve({ text: "late" }); })
      : { text: "ok" }
  });
  const first = await conversation.connect();
  assert.equal(await conversation.connect(), first, "a second connect returns the same session");
  const seen: string[] = [];
  const stop = conversation.on((event) => seen.push(event.type));
  const asking = conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "hi" } });
  await tick();
  const barge = await conversation.ingestSignal({ fromId: "supervisor", sequence: 1, signal: { kind: "speech", probability: 0.9 } });
  assert.deepEqual(barge.actions.map((a) => a.kind), ["interrupt_response"]);
  assert.deepEqual(conversation.floorState(), { holderId: "supervisor", queue: [] }, "the interrupter gets the floor");
  stop();
  release();
  await asking;
  await conversation.ingestSignal({ fromId: "supervisor", sequence: 2, signal: { kind: "transcript.partial", text: "wait" } });
  assert.equal(conversation.events().at(-1)?.type, "speculation_begun");
  conversation.close();
  const last = conversation.events().at(-1);
  assert.equal(last?.type === "speculation_rolled_back" ? last.reason : last?.type, "conversation_closed");
  assert.deepEqual(seen, ["speculation_begun", "barge_in", "speculation_rolled_back"], "nothing after stop() reaches the listener");
  assert.equal(conversation.events().length, 5);
  assert.equal(conversation.plane.status, "closed");
  agentSide.send({ data: new TextEncoder().encode("still open"), mimeType: "text/plain" });
  await tick();
  assert.deepEqual(got, ["still open"], "close() does not close the transport");
});

test("semantic plane: resolving returns a resolved copy; the object you passed can be resolved again", () => {
  const [transport] = createLoopbackRealtimeTransportPair();
  const plane = createSemanticMediaPlane({ transport, sessionId: "r", clock: () => 10 });
  const early = plane.beginSpeculation({ partialInput: "hi", predictedEndAt: 20, idFactory: () => "x" });
  const kept = plane.resolveSpeculation(early, { actualEndAt: 20, predictionHeld: true });
  const again = plane.resolveSpeculation(early, { actualEndAt: 30, predictionHeld: false });
  assert.equal(early.status, "speculating", "the original is not changed");
  assert.deepEqual([kept.status, again.status], ["committed", "rolled_back"], "the plane keeps no record, so both resolves run");
  assert.throws(() => plane.resolveSpeculation(kept, { actualEndAt: 40, predictionHeld: true }), /already resolved/);
});

test("deep voice: a partial that extends the one in flight runs again; the earlier speculation is never resolved", async () => {
  const [agentSide] = createLoopbackRealtimeTransportPair();
  const speech = { id: "s", transcribe: async () => ({ text: "" }), synthesize: async () => ({ audio: new Uint8Array(1), format: "wav", contentType: "audio/wav" }) } as unknown as OmegaSpeechProvider;
  const runs: string[] = [];
  const pipeline = createDeepVoicePipeline({
    speech,
    run: async (text) => { runs.push(text); return `answer to: ${text}`; },
    transport: agentSide,
    latencySlo: { mouthToEarMs: 1_000 },
    agentId: "store",
    sessionId: "p2",
    participants: [member("caller", "human"), member("store", "agent")]
  });
  const first = await pipeline.speculate({ text: "What time", predictedEndAt: 1 });
  const second = await pipeline.speculate({ text: "What time do you close", predictedEndAt: 2 });
  assert.deepEqual(runs, ["What time", "What time do you close"], "run is called again on the longer text");
  assert.equal(first.status, "speculating", "the replaced speculation is not resolved");
  assert.notEqual(first.speculationId, second.speculationId);
  const turn = await pipeline.finalize({ text: "What time do you close today?", actualEndAt: 3 });
  assert.equal(turn.status, "committed");
  assert.equal(turn.committedResponse, "answer to: What time do you close", "the answer from the second run is said");
  pipeline.close();
});

test("methods: leave() rolls back the answer the person was waiting for; a failed connect is recorded and can be retried", async () => {
  const { conversation } = conversationFor({ agentTurn: ({ input }) => ({ text: input }) });
  await conversation.connect();
  await conversation.ingestSignal({ fromId: "caller", sequence: 1, signal: { kind: "transcript.partial", text: "hi" } });
  conversation.leave("caller");
  const tail = conversation.events().slice(-2).map((e) => (e.type === "speculation_rolled_back" ? `${e.type}:${e.reason}` : e.type));
  assert.deepEqual(tail, ["speculation_rolled_back:speaker_left_mid_turn", "participant_left_mid_turn"]);
  assert.deepEqual(conversation.participants().map((p) => p.id), ["supervisor", "desk"]);
  await conversation.ingestSignal({ fromId: "supervisor", sequence: 1, signal: { kind: "transcript.partial", text: "and" } });
  conversation.leave("desk");
  const agentGone = conversation.events().at(-2);
  assert.equal(agentGone?.type === "speculation_rolled_back" ? agentGone.reason : agentGone?.type, "agent_left_mid_turn");

  const [end] = createLoopbackRealtimeTransportPair();
  let failures = 1;
  const flaky = new Proxy(end, {
    get(target, key) {
      if (key === "negotiate") {
        return (offer: Record<string, unknown>) =>
          failures-- > 0 ? Promise.reject(new Error("no route to peer")) : target.negotiate(offer);
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const retrying = createLiveConversation({
    transport: flaky,
    agentId: "desk",
    conversationId: "retry",
    participants: [member("caller", "human"), member("desk", "agent")],
    agentTurn: () => ({ text: "ok" })
  });
  await assert.rejects(retrying.connect(), /no route to peer/);
  const failed = retrying.events().at(-1);
  assert.equal(failed?.type === "transport_error" ? failed.error : failed?.type, "no route to peer");
  const session = await retrying.connect();
  assert.ok(session, "the second connect negotiates again and succeeds");
});
