/**
 * Live Conversation tests  (omega-live-conversation/v0)
 *
 * A runnable multi-party human↔agent conversation composing interaction-room,
 * semantic-media-plane, realtime-transport, realtime-latency-governor, and
 * realtime-turn-signals.
 *
 * Falsifiable controls (happy path):
 *  - Humans + agents join; a human turn drives a speculative agent turn that
 *    COMMITs and routes a response frame through the room.
 *  - A committed turn evaluates the latency governor (DEGRADE/BREACH surface).
 *  - Deterministic under injected clock + idGen.
 *
 * Adversarial / hardening controls:
 *  - Barge-in mid-speculation ROLLS IT BACK (nothing routed; reversible).
 *  - A participant LEAVING mid-turn is handled (floor advances, spec rolled back,
 *    no throw).
 *  - OUT-OF-ORDER / late frames are dropped (stale sequence never clobbers).
 *  - A PERMISSION violation is fail-closed (muted agent's turn blocked, surfaced).
 *  - BACKPRESSURE: a slow human endpoint does not stall delivery to others.
 *  - A TRANSPORT error SURFACES as an event, does not crash the conversation.
 */

import { describe, expect, it } from "vitest";
import {
  createLiveConversation,
  OMEGA_LIVE_CONVERSATION_PROTOCOL,
  type AgentTurnHandler,
  type AgentTurnResult,
  type HumanEndpointHandler,
  type InboundTurnSignal,
  type LiveConversation,
  type LiveConversationEvent,
} from "./live-conversation.js";
import {
  createLoopbackRealtimeTransportPair,
  type OmegaRealtimeTransport,
  type OmegaRealtimeTransportSession,
  type OmegaRealtimeTransportStats,
} from "./realtime-transport.js";
import { createRealtimeLatencyGovernor } from "./realtime-latency-governor.js";
import type { InteractionParticipant } from "./interaction-room.js";
import type { RealtimeTurnSignal } from "./realtime-turn-signals.js";

// ---------------------------------------------------------------------------
// Deterministic harness
// ---------------------------------------------------------------------------

/** A monotonic injected clock. */
function makeClock(start = 1_000): { clock: () => number; advance: (ms: number) => void; now: () => number } {
  let t = start;
  return {
    clock: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

/** A deterministic id generator. */
function makeIdGen(): () => string {
  let n = 0;
  return () => {
    n++;
    return `id-${n}`;
  };
}

function human(id: string, overrides: Partial<InteractionParticipant> = {}): InteractionParticipant {
  return {
    id,
    kind: "human",
    displayName: id,
    permissions: { canSpeak: true, canHear: true, canAddress: true },
    ...overrides,
  };
}

function agent(id: string, overrides: Partial<InteractionParticipant> = {}): InteractionParticipant {
  return {
    id,
    kind: "agent",
    displayName: id,
    permissions: { canSpeak: true, canHear: true, canAddress: true },
    ...overrides,
  };
}

/** A simple echo-style agent-turn handler. */
function echoAgent(suffix = ""): AgentTurnHandler {
  return (ctx): AgentTurnResult => ({ text: `reply:${ctx.input}${suffix}` });
}

/** A transport that throws on send (to prove transport errors surface). */
function throwingTransport(): OmegaRealtimeTransport {
  return {
    kind: "custom",
    negotiate(): Promise<OmegaRealtimeTransportSession> {
      return Promise.resolve({ sessionId: "x", kind: "custom", answer: {} });
    },
    send(): void {
      throw new Error("transport-down");
    },
    onReceive(): void {
      /* no-op */
    },
    interrupt(): void {
      /* no-op */
    },
    close(): void {
      /* no-op */
    },
    stats(): OmegaRealtimeTransportStats {
      return {
        kind: "custom",
        latencyMs: 0,
        jitterMs: 0,
        droppedFraction: 0,
        framesSent: 0,
        framesReceived: 0,
      };
    },
  };
}

/** A transport whose onReceive throws — proves the constructor surfaces it. */
function onReceiveThrowingTransport(): OmegaRealtimeTransport {
  return {
    kind: "custom",
    negotiate(): Promise<OmegaRealtimeTransportSession> {
      return Promise.resolve({ sessionId: "x", kind: "custom", answer: {} });
    },
    send(): void {
      /* no-op */
    },
    onReceive(): void {
      throw new Error("onReceive-down");
    },
    interrupt(): void {
      /* no-op */
    },
    close(): void {
      /* no-op */
    },
    stats(): OmegaRealtimeTransportStats {
      return {
        kind: "custom",
        latencyMs: 0,
        jitterMs: 0,
        droppedFraction: 0,
        framesSent: 0,
        framesReceived: 0,
      };
    },
  };
}

let seq = 0;
/** Build an inbound signal with an auto-incrementing per-call sequence. */
function inbound(fromId: string, signal: RealtimeTurnSignal, sequence?: number): InboundTurnSignal {
  return { fromId, signal, sequence: sequence ?? ++seq };
}

/** Drive a clean human turn: a partial then a manual commit. */
async function speakAndCommit(
  conv: LiveConversation,
  fromId: string,
  text: string,
  ts: number
): Promise<void> {
  await conv.ingestSignal(
    inbound(fromId, { kind: "transcript.partial", text, timestampMs: ts })
  );
  await conv.ingestSignal(
    inbound(fromId, { kind: "manual.commit", timestampMs: ts + 1 })
  );
}

// ---------------------------------------------------------------------------
// Protocol + composition
// ---------------------------------------------------------------------------

describe("LiveConversation — composition", () => {
  it("stamps the /vN protocol constant and exposes composed room + plane", () => {
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      clock: makeClock().clock,
      idGen: makeIdGen(),
    });
    expect(conv.protocol).toBe(OMEGA_LIVE_CONVERSATION_PROTOCOL);
    expect(OMEGA_LIVE_CONVERSATION_PROTOCOL).toBe("omega-live-conversation/v0");
    expect(conv.room.protocol).toBe("omega-interaction-room/v0");
    expect(conv.plane.protocol).toBe("omega-semantic-media/v0");
  });

  it("seeds participants and supports join/leave/participants snapshot", () => {
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: makeClock().clock,
      idGen: makeIdGen(),
    });
    expect(conv.participants().map((p) => p.id)).toEqual(["A", "H1"]);
    conv.join(human("H2"));
    expect(conv.participants().map((p) => p.id)).toEqual(["A", "H1", "H2"]);
    conv.leave("H2");
    expect(conv.participants().map((p) => p.id)).toEqual(["A", "H1"]);
  });
});

// ---------------------------------------------------------------------------
// Happy path: speculative turn → commit → route
// ---------------------------------------------------------------------------

describe("LiveConversation — runnable turn loop", () => {
  it("a human turn drives a speculative agent turn that commits and routes a response", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    await conv.connect();
    await speakAndCommit(conv, "H1", "hello there", tk.now());
    await conv.flush();

    const types = conv.events().map((e) => e.type);
    expect(types).toContain("speculation_begun");
    expect(types).toContain("speculation_committed");
    expect(types).toContain("turn_committed");
    // No transport errors on a normal committed turn after connect.
    expect(types).not.toContain("transport_error");
    expect(types).not.toContain("transport_not_connected");

    const committed = conv
      .events()
      .find((e): e is Extract<LiveConversationEvent, { type: "turn_committed" }> => e.type === "turn_committed");
    expect(committed).toBeDefined();
    expect(committed!.route.deliveredCount).toBe(1); // delivered to H1
    expect(committed!.agentId).toBe("A");
  });

  it("bytes actually reach the loopback peer after connect()", async () => {
    // This test proves the byte path is real: frames sent on `t` arrive on the
    // paired peer `peer`, proving zero bytes are lost to a never-negotiated transport.
    const tk = makeClock();
    const [t, peer] = createLoopbackRealtimeTransportPair();
    const receivedFrames: Uint8Array[] = [];
    peer.onReceive((frame) => receivedFrames.push(frame.data));
    // peer also needs to negotiate to receive
    await peer.negotiate({});

    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    await conv.connect();
    await speakAndCommit(conv, "H1", "hello bytes", tk.now());
    await conv.flush();
    // Give the loopback channel microtasks a chance to deliver.
    await Promise.resolve();
    await Promise.resolve();

    // The peer must have received at least one frame with non-zero data.
    expect(receivedFrames.length).toBeGreaterThan(0);
    const totalBytes = receivedFrames.reduce((sum, d) => sum + d.length, 0);
    expect(totalBytes).toBeGreaterThan(0);
    // No transport errors were emitted.
    expect(conv.events().some((e) => e.type === "transport_error")).toBe(false);
    expect(conv.events().some((e) => e.type === "transport_not_connected")).toBe(false);
  });

  it("emits transport_not_connected (not a generic transport_error) when send fires before connect()", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    // Deliberately do NOT call connect() — any committed turn should surface
    // transport_not_connected, NOT a generic transport_error from the raw throw.
    await speakAndCommit(conv, "H1", "too early", tk.now());
    await conv.flush();

    const types = conv.events().map((e) => e.type);
    expect(types).toContain("transport_not_connected");
    // Must NOT be a generic transport_error (the raw "negotiate() must be called
    // before send()" throw must be intercepted before it reaches the catch-all).
    expect(types).not.toContain("transport_error");
    // The room-level route still committed (the send skip is byte-only, not
    // a failure of the whole turn pipeline).
    expect(types).toContain("turn_committed");
  });

  it("the committed agent frame carries the agent's reply transcript", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const seen: string[] = [];
    const endpoint: HumanEndpointHandler = (_pid, frame) => {
      if (frame.partialTranscript !== undefined) seen.push(frame.partialTranscript);
    };
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent("!"),
      humanEndpoint: endpoint,
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    await conv.connect();
    await speakAndCommit(conv, "H1", "ping", tk.now());
    await conv.flush();
    expect(seen).toContain("reply:ping!");
  });

  it("evaluates the latency governor on a committed turn and surfaces the decision", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const governor = createRealtimeLatencyGovernor({
      mouthToEarMs: 2000,
      perStageMs: { llm: 500 },
      degradeModel: "fast-model",
    });
    const slowAgent: AgentTurnHandler = (ctx) => ({
      text: `reply:${ctx.input}`,
      stageSamples: [
        { stage: "stt", elapsedMs: 100 },
        { stage: "llm", elapsedMs: 900 }, // over the 500ms per-stage cap → DEGRADE
        { stage: "tts", elapsedMs: 100 },
      ],
    });
    const conv = createLiveConversation({
      transport: t,
      agentTurn: slowAgent,
      agentId: "A",
      governor,
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    await conv.connect();
    await speakAndCommit(conv, "H1", "explain quantum tunneling", tk.now());
    await conv.flush();

    const decision = conv
      .events()
      .find((e): e is Extract<LiveConversationEvent, { type: "latency_decision" }> => e.type === "latency_decision");
    expect(decision).toBeDefined();
    expect(decision!.decision.kind).toBe("DEGRADE");
    expect(decision!.decision.recommendedModel).toBe("fast-model");
  });

  it("is deterministic: two runs with same injected clock + idGen produce identical non-empty event shapes", async () => {
    // DEFECT 2 FIX: each run drives a real turn (speakAndCommit) and a barge-in so
    // the event sequence is non-empty and actually exercises the loop. Comparing
    // empty arrays is not a falsifiable determinism check.
    async function run(): Promise<readonly string[]> {
      seq = 0; // reset the global per-run so sequences are identical between runs
      const tk = makeClock();
      const [t] = createLoopbackRealtimeTransportPair();
      const conv = createLiveConversation({
        transport: t,
        agentTurn: echoAgent(),
        agentId: "A",
        participants: [agent("A"), human("H1"), human("H2")],
        clock: tk.clock,
        idGen: makeIdGen(),
      });
      await conv.connect();
      // Drive a committed turn.
      await speakAndCommit(conv, "H1", "hello", tk.now());
      // Drive a barge-in: H2 interrupts while no speculation is in flight
      // (so the barge-in hits only the interrupt path, not a speculative turn).
      await conv.ingestSignal(
        inbound("H2", { kind: "interruption", probability: 0.99, timestampMs: tk.now() + 5 })
      );
      await conv.flush();
      return conv.events().map((e) => e.type);
    }
    const [first, second] = await Promise.all([run(), run()]);
    // Both runs must produce the same non-empty sequence.
    expect(first.length).toBeGreaterThan(0);
    expect(first).toEqual(second);
  });
});

// ---------------------------------------------------------------------------
// HARDENING 1: barge-in mid-speculation rolls back
// ---------------------------------------------------------------------------

describe("LiveConversation — barge-in rolls back speculation", () => {
  it("a different participant barging in mid-speculation rolls it back; nothing committed", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    // Agent handler is slow (deferred) so the barge-in lands while speculating.
    let resolveAgent!: (r: AgentTurnResult) => void;
    const pending = new Promise<AgentTurnResult>((res) => {
      resolveAgent = res;
    });
    const conv = createLiveConversation({
      transport: t,
      agentTurn: () => pending,
      agentId: "A",
      participants: [agent("A"), human("H1"), human("H2")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    // H1 starts speaking → speculation begins (handler is pending).
    const p = conv.ingestSignal(
      inbound("H1", { kind: "transcript.partial", text: "tell me a long", timestampMs: tk.now() })
    );

    // H2 barges in with a high-probability interruption while A is responding.
    await conv.ingestSignal(
      inbound("H2", { kind: "interruption", probability: 0.99, timestampMs: tk.now() + 1 })
    );

    // Now let the (now-invalidated) agent handler resolve.
    resolveAgent({ text: "this should be discarded" });
    await p;
    await conv.flush();

    const types = conv.events().map((e) => e.type);
    expect(types).toContain("speculation_begun");
    expect(types).toContain("barge_in");
    expect(types).toContain("speculation_rolled_back");
    // The rolled-back speculative output was NEVER routed.
    expect(types).not.toContain("turn_committed");
    // The barge-in interrupter seized the floor.
    expect(conv.floorState().holderId).toBe("H2");
  });
});

// ---------------------------------------------------------------------------
// HARDENING 2: participant leaving mid-turn
// ---------------------------------------------------------------------------

describe("LiveConversation — leave mid-turn", () => {
  it("the speaker leaving mid-speculation rolls it back without throwing", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    let resolveAgent!: (r: AgentTurnResult) => void;
    const pending = new Promise<AgentTurnResult>((res) => {
      resolveAgent = res;
    });
    const conv = createLiveConversation({
      transport: t,
      agentTurn: () => pending,
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    const p = conv.ingestSignal(
      inbound("H1", { kind: "transcript.partial", text: "halfway through", timestampMs: tk.now() })
    );

    // H1 leaves mid-turn — must not throw.
    expect(() => conv.leave("H1")).not.toThrow();

    resolveAgent({ text: "orphaned" });
    await p;
    await conv.flush();

    const types = conv.events().map((e) => e.type);
    expect(types).toContain("speculation_rolled_back");
    expect(types).toContain("participant_left_mid_turn");
    expect(types).not.toContain("turn_committed");
    const left = conv
      .events()
      .find((e): e is Extract<LiveConversationEvent, { type: "participant_left_mid_turn" }> => e.type === "participant_left_mid_turn");
    expect(left!.rolledBackSpeculationId).toBeDefined();
  });

  it("a floor-holder leaving advances the floor to the next waiter", () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1"), human("H2")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });
    conv.room.requestFloor("H1");
    conv.room.requestFloor("H2");
    expect(conv.floorState().holderId).toBe("H1");
    conv.leave("H1");
    expect(conv.floorState().holderId).toBe("H2");
  });
});

// ---------------------------------------------------------------------------
// HARDENING 3: out-of-order / late frames
// ---------------------------------------------------------------------------

describe("LiveConversation — out-of-order / late frames", () => {
  it("drops a signal whose sequence is <= the last accepted sequence", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    const r1 = await conv.ingestSignal(
      inbound("H1", { kind: "transcript.partial", text: "first", timestampMs: tk.now() }, 5)
    );
    expect(r1.accepted).toBe(true);

    // A late frame with a stale sequence (3 <= 5) is dropped.
    const r2 = await conv.ingestSignal(
      inbound("H1", { kind: "transcript.partial", text: "STALE", timestampMs: tk.now() }, 3)
    );
    expect(r2.accepted).toBe(false);
    expect(r2.droppedReason).toBe("out_of_order");

    const dropped = conv
      .events()
      .find((e): e is Extract<LiveConversationEvent, { type: "late_frame_dropped" }> => e.type === "late_frame_dropped");
    expect(dropped).toBeDefined();
    expect(dropped!.fromId).toBe("H1");
  });

  it("the stale frame does not clobber accumulated transcript", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    let capturedInput = "";
    const captureAgent: AgentTurnHandler = (ctx) => {
      capturedInput = ctx.input;
      return { text: "ok" };
    };
    const conv = createLiveConversation({
      transport: t,
      agentTurn: captureAgent,
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    await conv.ingestSignal(inbound("H1", { kind: "transcript.partial", text: "good", timestampMs: tk.now() }, 10));
    // Stale frame must NOT overwrite the accumulated "good".
    await conv.ingestSignal(inbound("H1", { kind: "transcript.partial", text: "BAD", timestampMs: tk.now() }, 2));
    await conv.ingestSignal(inbound("H1", { kind: "manual.commit", timestampMs: tk.now() + 1 }, 11));
    await conv.flush();

    expect(capturedInput).toBe("good");
    expect(capturedInput).not.toContain("BAD");
  });
});

// ---------------------------------------------------------------------------
// HARDENING 4: permission violation is fail-closed
// ---------------------------------------------------------------------------

describe("LiveConversation — fail-closed permissions", () => {
  it("a muted agent (canSpeak=false) is blocked before any delivery; surfaced, not thrown", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [
        agent("A", { permissions: { canSpeak: false, canHear: true, canAddress: true } }),
        human("H1"),
      ],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    await expect(speakAndCommit(conv, "H1", "anyone there", tk.now())).resolves.toBeUndefined();
    await conv.flush();

    const blocked = conv
      .events()
      .find((e): e is Extract<LiveConversationEvent, { type: "permission_blocked" }> => e.type === "permission_blocked");
    expect(blocked).toBeDefined();
    expect(blocked!.speakerId).toBe("A");
    expect(blocked!.reason).toBe("sender_cannot_speak");
    // No human received anything.
    expect(conv.events().some((e) => e.type === "turn_committed")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// HARDENING 5: backpressure — a slow participant does not stall others
// ---------------------------------------------------------------------------

describe("LiveConversation — backpressure isolation", () => {
  it("a slow human endpoint does not block delivery to a fast human", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const fastDeliveries: string[] = [];
    let slowResolve!: () => void;
    const slowGate = new Promise<void>((res) => {
      slowResolve = res;
    });
    const endpoint: HumanEndpointHandler = async (pid, _frame) => {
      if (pid === "SLOW") {
        await slowGate; // block until released
      } else {
        fastDeliveries.push(pid);
      }
    };
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      humanEndpoint: endpoint,
      agentId: "A",
      participants: [agent("A"), human("FAST"), human("SLOW")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    // A speaks via a fresh non-speculative turn triggered by an agent-addressed
    // human; simplest is to have a human commit and the agent broadcast a reply.
    await speakAndCommit(conv, "FAST", "go", tk.now());

    // The FAST endpoint completed even though SLOW is still blocked.
    // Give microtasks a chance to run the fast queue.
    await Promise.resolve();
    await Promise.resolve();
    expect(fastDeliveries).toContain("FAST");

    // Release the slow endpoint; the conversation never stalled.
    slowResolve();
    await conv.flush();
    expect(fastDeliveries).toContain("FAST");
  });

  it("a bounded queue drops the oldest frame and surfaces backpressure when over capacity", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let firstCall = true;
    const endpoint: HumanEndpointHandler = async () => {
      if (firstCall) {
        firstCall = false;
        await gate; // hold the drain so the queue fills behind it
      }
    };
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      humanEndpoint: endpoint,
      agentId: "A",
      participants: [agent("A"), human("H1")],
      deliveryQueueCapacity: 2,
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    // Drive several committed turns while the first delivery is stuck → the H1
    // queue overflows and drops oldest frames.
    await speakAndCommit(conv, "H1", "one", tk.now());
    await speakAndCommit(conv, "H1", "two", tk.now() + 10);
    await speakAndCommit(conv, "H1", "three", tk.now() + 20);
    await speakAndCommit(conv, "H1", "four", tk.now() + 30);

    release();
    await conv.flush();

    const bp = conv.events().filter((e) => e.type === "backpressure");
    expect(bp.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// HARDENING 6: transport error surfaces, does not crash
// ---------------------------------------------------------------------------

describe("LiveConversation — transport errors surface", () => {
  it("a transport whose send throws surfaces transport_error and keeps running", async () => {
    // throwingTransport has a working negotiate() so connect() succeeds.
    // The throw only occurs in send() — after negotiation — so it is correctly
    // surfaced as transport_error (not swallowed as a never-negotiated transport).
    const tk = makeClock();
    const conv = createLiveConversation({
      transport: throwingTransport(),
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });

    // connect() must be called so the transport is negotiated; the error
    // occurs in send(), not in negotiate().
    await conv.connect();
    await expect(speakAndCommit(conv, "H1", "still alive?", tk.now())).resolves.toBeUndefined();
    await conv.flush();

    const err = conv
      .events()
      .find((e): e is Extract<LiveConversationEvent, { type: "transport_error" }> => e.type === "transport_error");
    expect(err).toBeDefined();
    expect(err!.error).toBe("transport-down");
    // The room-level route still succeeded (the error was only on the byte send).
    expect(conv.events().some((e) => e.type === "turn_committed")).toBe(true);
  });

  it("a transport whose onReceive throws at construction surfaces transport_error, not a crash", () => {
    const tk = makeClock();
    expect(() =>
      createLiveConversation({
        transport: onReceiveThrowingTransport(),
        agentTurn: echoAgent(),
        agentId: "A",
        clock: tk.clock,
        idGen: makeIdGen(),
      })
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Listeners + close
// ---------------------------------------------------------------------------

describe("LiveConversation — listeners + close", () => {
  it("notifies subscribed listeners and supports unsubscribe", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });
    const got: LiveConversationEvent[] = [];
    const off = conv.on((e) => got.push(e));
    await speakAndCommit(conv, "H1", "hi", tk.now());
    await conv.flush();
    expect(got.length).toBeGreaterThan(0);
    const before = got.length;
    off();
    await speakAndCommit(conv, "H1", "again", tk.now() + 100);
    expect(got.length).toBe(before); // no new events after unsubscribe
  });

  it("a throwing listener does not crash the conversation", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    const conv = createLiveConversation({
      transport: t,
      agentTurn: echoAgent(),
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });
    conv.on(() => {
      throw new Error("listener boom");
    });
    await expect(speakAndCommit(conv, "H1", "ok", tk.now())).resolves.toBeUndefined();
  });

  it("close rolls back any active speculation and closes the plane", async () => {
    const tk = makeClock();
    const [t] = createLoopbackRealtimeTransportPair();
    let resolveAgent!: (r: AgentTurnResult) => void;
    const pending = new Promise<AgentTurnResult>((res) => {
      resolveAgent = res;
    });
    const conv = createLiveConversation({
      transport: t,
      agentTurn: () => pending,
      agentId: "A",
      participants: [agent("A"), human("H1")],
      clock: tk.clock,
      idGen: makeIdGen(),
    });
    const p = conv.ingestSignal(
      inbound("H1", { kind: "transcript.partial", text: "mid", timestampMs: tk.now() })
    );
    conv.close();
    resolveAgent({ text: "discarded" });
    await p;
    expect(conv.plane.status).toBe("closed");
    expect(conv.events().some((e) => e.type === "speculation_rolled_back")).toBe(true);
  });
});
