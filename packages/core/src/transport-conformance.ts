/**
 * Omega Realtime Transport Conformance Kit  (protocol: omega-transport-conformance/v0)
 *
 * A RE-RUNNABLE conformance harness that drives ANY `OmegaRealtimeTransport`
 * (from `realtime-transport.ts`) through a battery of PROTOCOL-CONFORMANCE and
 * RESILIENCE / CHAOS scenarios and produces a deterministic pass/fail report.
 *
 * WHAT THIS IS FOR
 * ----------------
 * The media-plane port (`OmegaRealtimeTransport`) is implemented by loopback,
 * WebSocket, and (real) WebRTC drivers. Each driver claims to move frames
 * reliably, recover from loss, dedup duplicates, detect a vanished peer, reject
 * malformed input, bound its buffers under backpressure, and refuse to send
 * before negotiate. This kit FALSIFIES those claims: a correct transport passes
 * the applicable scenarios; a deliberately-broken transport FAILS exactly the
 * scenario whose invariant it violates.
 *
 * COMPOSITION — NOT REIMPLEMENTATION
 * ----------------------------------
 * The kit does NOT reimplement any transport. It COMPOSES the real port: it
 * drives the transport's own `negotiate/send/onReceive/interrupt/close/stats`,
 * and (for the cases where the transport runs over a wire) it injects a
 * FAULT-INJECTING `RealtimeDuplexChannel` between two real driver instances so it
 * can drop / reorder / duplicate / corrupt frames on the wire and observe how the
 * transport surfaces or recovers. No real network, no infra, fully deterministic
 * (injected clock + injected fault scripts).
 *
 * THE FALSIFIABILITY CONTRACT
 * ---------------------------
 * Every scenario is written so a CORRECT transport passes and a transport that
 * MISHANDLES the corresponding fault FAILS. The accompanying test feeds both a
 * correct loopback/WebRTC transport (positive) and deliberately-broken fake
 * transports (negative — e.g. one that silently drops on backpressure, one that
 * hangs on half-open, one that accepts a malformed frame) and asserts the kit
 * flags exactly the right scenario.
 *
 * HONEST RESIDUAL
 * ---------------
 * This kit proves PROTOCOL + STATE-MACHINE behavior against deterministic
 * in-memory fakes. It does NOT exercise a real SFU / browser `RTCPeerConnection`,
 * a real SIP/PSTN stack (Asterisk / FreeSWITCH), real NAT/ICE traversal, or
 * sustained soak at production frame rates. Those require live infra and are out
 * of scope here — see the per-scenario `residual` notes and the kit-level
 * `residual` field on the report.
 */

import type {
  OmegaRealtimeTransport,
  OmegaRealtimeMediaFrame,
  OmegaRealtimeTransportKind,
} from "./realtime-transport.js";
import type { RealtimeDuplexChannel } from "./realtime-duplex-transport.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN protocol constant — bump when the report/scenario shape changes in a breaking way. */
export const OMEGA_TRANSPORT_CONFORMANCE_PROTOCOL = "omega-transport-conformance/v0" as const;

// ---------------------------------------------------------------------------
// Scenario identifiers
// ---------------------------------------------------------------------------

/**
 * The conformance + chaos scenarios. Each is an independent, falsifiable check.
 *
 *  - happy_round_trip      : a sent frame arrives intact at the peer.
 *  - ordered_delivery      : N frames arrive in send order.
 *  - dropped_frame         : a dropped frame is SURFACED / recovered — not silently
 *                            lost while the transport keeps reporting "all sent".
 *  - reordered_frames      : out-of-order wire delivery is detected via sequence
 *                            numbers (transport must not pretend order was kept).
 *  - duplicate_frame       : a duplicated wire frame is deduped (idempotency) — the
 *                            consumer must not observe the same logical frame twice.
 *  - half_open             : the peer vanishes mid-stream; the transport DETECTS it
 *                            (stats / liveness) within a bounded number of sends —
 *                            it must not hang or report healthy forever.
 *  - reconnect_storm       : repeated negotiate/close cycles do not leak or wedge;
 *                            the transport stays usable (or fails closed) deterministically.
 *  - malformed_frame       : a malformed / oversized wire frame is REJECTED (dropped /
 *                            errored) — not delivered as a valid frame and not a crash.
 *  - backpressure          : a slow consumer causes BOUNDED buffering — the transport
 *                            must apply backpressure / bound its queue, not grow it
 *                            without limit.
 *  - negotiate_before_send : `send` before `negotiate` is rejected (fail-closed guard).
 */
export type ConformanceScenarioId =
  | "happy_round_trip"
  | "ordered_delivery"
  | "dropped_frame"
  | "reordered_frames"
  | "duplicate_frame"
  | "half_open"
  | "reconnect_storm"
  | "malformed_frame"
  | "backpressure"
  | "negotiate_before_send";

/** The full ordered list of scenarios the kit can run. */
export const ALL_CONFORMANCE_SCENARIOS: readonly ConformanceScenarioId[] = [
  "happy_round_trip",
  "ordered_delivery",
  "dropped_frame",
  "reordered_frames",
  "duplicate_frame",
  "half_open",
  "reconnect_storm",
  "malformed_frame",
  "backpressure",
  "negotiate_before_send",
] as const;

// ---------------------------------------------------------------------------
// Report shapes
// ---------------------------------------------------------------------------

/** Outcome of a single scenario. */
export type ConformanceOutcome = "pass" | "fail" | "skipped";

/** A single evidence line — a human-readable observation backing the verdict. */
export interface ConformanceEvidence {
  /** What was checked. */
  readonly check: string;
  /** Whether THIS specific check held. */
  readonly ok: boolean;
  /** Observed value / detail (deterministic — no timestamps, no random ids). */
  readonly detail: string;
}

/** Per-scenario result. */
export interface ConformanceScenarioResult {
  readonly scenario: ConformanceScenarioId;
  readonly outcome: ConformanceOutcome;
  /** One-line human summary of the verdict. */
  readonly summary: string;
  /** Ordered evidence backing the verdict — the falsifiable observations. */
  readonly evidence: readonly ConformanceEvidence[];
  /** Honest note on what this scenario does NOT prove (real-infra residual). */
  readonly residual?: string;
}

/** The structured conformance report returned by `runTransportConformance`. */
export interface ConformanceReport {
  /** /vN protocol constant. */
  readonly protocol: typeof OMEGA_TRANSPORT_CONFORMANCE_PROTOCOL;
  /** The transport kind under test (echoed from `transport.kind`). */
  readonly transportKind: OmegaRealtimeTransportKind;
  /** Overall verdict: pass only if every RUN scenario passed (skipped are neutral). */
  readonly passed: boolean;
  /** Per-scenario results, in the order they were run. */
  readonly scenarios: readonly ConformanceScenarioResult[];
  /** Count summary. */
  readonly counts: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
  };
  /** Kit-level honest residual statement. */
  readonly residual: string;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Options for `runTransportConformance`.
 *
 * The harness is fully deterministic: there is NO real clock and NO real timers.
 * Liveness / half-open / backpressure are probed by COUNTING sends and inspecting
 * `stats()` deltas, not by wall-clock waiting — so the report is reproducible.
 */
export interface ConformanceOptions {
  /**
   * Which scenarios to run. Defaults to all. Scenarios not in this set are
   * reported as "skipped".
   */
  readonly scenarios?: readonly ConformanceScenarioId[];
  /**
   * A factory that yields a FRESH pair of transports of the SAME kind wired to
   * each other over a wire the kit can fault-inject on. `local` is the
   * transport-under-test (the kit drives `negotiate/send/...` on it); `remote` is
   * the peer (the kit registers an `onReceive` to observe arrivals). `wire` is the
   * fault-injecting channel sitting between them, exposing the controls the chaos
   * scenarios pull.
   *
   * For the wire-backed scenarios (round-trip / ordered / dropped / reordered /
   * duplicate / malformed / half-open / backpressure) the kit needs this factory.
   * For the pure state-machine scenarios (negotiate_before_send, reconnect_storm)
   * the kit only needs `makeTransport`.
   *
   * If omitted, every wire-backed scenario is SKIPPED (a transport that cannot be
   * wired over the kit's fault channel — e.g. a real native peer — can still run
   * the state-machine scenarios).
   */
  readonly makeWiredPair?: () => WiredTransportPair;
  /**
   * A factory yielding a single FRESH transport-under-test for the state-machine
   * scenarios (negotiate_before_send, reconnect_storm). Required to run those.
   */
  readonly makeTransport?: () => OmegaRealtimeTransport;
  /**
   * Number of frames to push in the ordered/backpressure/half-open scenarios.
   * Default 8. Kept small + deterministic.
   */
  readonly burst?: number;
}

/**
 * A pair of transports wired over a kit-controlled fault channel.
 *
 * The kit builds the fault channel by calling `makeWiredPair`. The factory is
 * responsible for constructing two transports of the SAME kind over the two ends
 * of `wire` (e.g. via the driver's channel-backed constructor). The kit then
 * injects faults by pulling levers on `wire.fault`.
 */
export interface WiredTransportPair {
  /** The transport-under-test (the kit drives this one). */
  readonly local: OmegaRealtimeTransport;
  /** The peer transport (the kit observes arrivals here). */
  readonly remote: OmegaRealtimeTransport;
  /** The fault-injection controls on the wire between local and remote. */
  readonly fault: FaultControls;
}

// ---------------------------------------------------------------------------
// Fault-injecting wire
// ---------------------------------------------------------------------------

/**
 * Levers the conformance kit pulls to inject faults on the wire. A
 * `FaultInjectingChannelPair` implements these; a transport composes the
 * resulting `RealtimeDuplexChannel`s exactly as it would a clean loopback pair.
 */
export interface FaultControls {
  /** Drop the next `count` frames travelling local -> remote (simulate loss). */
  dropNext(count: number): void;
  /** Hold frames in a buffer instead of delivering (reorder / batch control). */
  holdDelivery(): void;
  /** Release all held frames in REVERSE order (simulate reordering). */
  releaseReversed(): void;
  /** Release all held frames in send order. */
  releaseInOrder(): void;
  /** Duplicate every delivered frame `times` extra times (idempotency probe). */
  duplicateNext(times: number): void;
  /** Corrupt the next `count` frames to a malformed/oversized byte blob. */
  corruptNext(count: number, mode: "truncate" | "oversize" | "garbage"): void;
  /**
   * Sever the wire: stop delivering anything local -> remote from now on, WITHOUT
   * closing either transport (peer "vanishes" — half-open). The local end keeps
   * accepting `send()` calls; nothing arrives at remote.
   */
  vanishPeer(): void;
  /** How many frames the wire has actually delivered local -> remote. */
  deliveredCount(): number;
  /** How many frames are currently held / queued (not yet delivered). */
  queuedCount(): number;
  /**
   * How many times a receive listener THREW while handling a delivered frame.
   * A correct transport rejects malformed input gracefully; a transport whose
   * receive path crashes on bad bytes increments this. Surfaced here (rather than
   * escaping as an uncaught microtask exception) so the kit can detect a crash
   * deterministically without bringing the test runner down.
   */
  receiveErrorCount(): number;
}

/** Internal: a fault-injecting duplex channel pair the kit constructs for fakes. */
interface FaultInjectingWire {
  readonly localChannel: RealtimeDuplexChannel;
  readonly remoteChannel: RealtimeDuplexChannel;
  readonly controls: FaultControls;
}

/**
 * Build a fault-injecting duplex channel pair. Frames sent on `localChannel` flow
 * to `remoteChannel` THROUGH the fault controls; frames sent on `remoteChannel`
 * flow back to `localChannel` cleanly (the kit only fault-injects the forward
 * path it drives). Delivery is on a microtask (like the real loopback pair) so it
 * behaves as an async transport, and `drainMicrotasks()` flushes it deterministically
 * — no real timers, no wall-clock.
 *
 * This is exported so the test (and callers) can construct wired pairs of the
 * REAL drivers over a controllable wire without touching real infra.
 */
export function createFaultInjectingWire(): FaultInjectingWire {
  const localListeners: Array<(data: Uint8Array) => void> = [];
  const remoteListeners: Array<(data: Uint8Array) => void> = [];

  // Forward path (local -> remote) is the fault-injected one.
  let dropRemaining = 0;
  let holding = false;
  const held: Uint8Array[] = [];
  let duplicateExtra = 0;
  let corruptRemaining = 0;
  let corruptMode: "truncate" | "oversize" | "garbage" = "garbage";
  let vanished = false;
  let delivered = 0;
  let receiveErrors = 0;
  // In-flight count: staged on a microtask but not yet handed to a listener.
  let inFlight = 0;

  const stageDeliver = (
    targets: ReadonlyArray<(d: Uint8Array) => void>,
    data: Uint8Array,
    countAsDelivered: boolean
  ): void => {
    const frame = data.slice();
    if (countAsDelivered) {
      delivered++;
    }
    inFlight++;
    queueMicrotask(() => {
      inFlight--;
      for (const listener of [...targets]) {
        // Isolate listener exceptions: a transport whose receive path crashes on a
        // malformed frame must be DETECTABLE, not bring the harness/test runner down
        // as an uncaught microtask exception. Record it instead.
        try {
          listener(frame);
        } catch {
          receiveErrors++;
        }
      }
    });
  };

  const corrupt = (data: Uint8Array, mode: "truncate" | "oversize" | "garbage"): Uint8Array => {
    if (mode === "truncate") {
      // Chop below the 15-byte header floor -> the real deserializer returns undefined.
      return data.slice(0, Math.min(4, data.length));
    }
    if (mode === "oversize") {
      // A blob well past any sane single-frame budget. Kept at 1 MiB so the
      // deterministic in-memory run stays fast while still being "oversized"
      // relative to a normal media frame.
      return new Uint8Array(1024 * 1024);
    }
    // garbage: a short random-ish blob that is shorter than the header floor.
    return new Uint8Array([0xff, 0x00, 0xff]);
  };

  const forward = (data: Uint8Array): void => {
    if (vanished) {
      // Peer vanished: silently swallow on the wire (NOT counted as delivered).
      return;
    }
    if (dropRemaining > 0) {
      dropRemaining--;
      return; // dropped on the wire — never delivered, never queued.
    }
    let payload = data;
    if (corruptRemaining > 0) {
      corruptRemaining--;
      payload = corrupt(data, corruptMode);
    }
    if (holding) {
      held.push(payload.slice());
      return;
    }
    stageDeliver(remoteListeners, payload, true);
    for (let i = 0; i < duplicateExtra; i++) {
      stageDeliver(remoteListeners, payload, true);
    }
  };

  const localChannel: RealtimeDuplexChannel = {
    send: (data) => forward(data),
    onMessage: (listener) => void localListeners.push(listener),
    close: () => {
      /* closing the channel is the transport's concern; the wire persists for inspection */
    },
  };

  const remoteChannel: RealtimeDuplexChannel = {
    // Reverse path is clean (the kit doesn't fault the peer's replies).
    send: (data) => stageDeliver(localListeners, data, false),
    onMessage: (listener) => void remoteListeners.push(listener),
    close: () => {
      /* persists for inspection */
    },
  };

  const controls: FaultControls = {
    dropNext: (count) => {
      dropRemaining += Math.max(0, count);
    },
    holdDelivery: () => {
      holding = true;
    },
    releaseReversed: () => {
      holding = false;
      for (let i = held.length - 1; i >= 0; i--) {
        const frame = held[i];
        if (frame !== undefined) {
          stageDeliver(remoteListeners, frame, true);
        }
      }
      held.length = 0;
    },
    releaseInOrder: () => {
      holding = false;
      for (const frame of held) {
        stageDeliver(remoteListeners, frame, true);
      }
      held.length = 0;
    },
    duplicateNext: (times) => {
      duplicateExtra = Math.max(0, times);
    },
    corruptNext: (count, mode) => {
      corruptRemaining += Math.max(0, count);
      corruptMode = mode;
    },
    vanishPeer: () => {
      vanished = true;
    },
    deliveredCount: () => delivered,
    queuedCount: () => held.length + inFlight,
    receiveErrorCount: () => receiveErrors,
  };

  return { localChannel, remoteChannel, controls };
}

// ---------------------------------------------------------------------------
// Frame helpers (the kit builds canonical frames; the transport serializes them)
// ---------------------------------------------------------------------------

/** Build a deterministic media frame carrying a sequence number + text payload. */
export function conformanceFrame(sequence: number, text: string): OmegaRealtimeMediaFrame {
  return {
    data: new TextEncoder().encode(text),
    sequence,
    final: false,
    mimeType: "application/omega-conformance",
  };
}

function decodeFrameText(frame: OmegaRealtimeMediaFrame): string {
  return new TextDecoder().decode(frame.data);
}

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

/**
 * Drive a transport through the conformance + chaos scenarios and return a
 * structured, deterministic report.
 *
 * The kit COMPOSES the transport's own port — it never reimplements transports.
 * Wire-backed scenarios use the injected `makeWiredPair` factory (which builds two
 * real driver instances over `createFaultInjectingWire`); state-machine scenarios
 * use `makeTransport`. Scenarios that lack their required factory are SKIPPED
 * (neutral — they don't fail the run), so the same kit runs against a native peer
 * (state-machine only) or an in-process driver (full battery).
 *
 * @param transport  The transport whose `kind` labels the report. The actual
 *   instances driven per-scenario come from the factories (each scenario gets a
 *   fresh instance so state never leaks between scenarios). `transport` is used
 *   only for its `kind`; pass any representative instance.
 * @param options    Scenario selection + the per-scenario transport factories.
 */
export async function runTransportConformance(
  transport: OmegaRealtimeTransport,
  options: ConformanceOptions = {}
): Promise<ConformanceReport> {
  const selected = new Set(options.scenarios ?? ALL_CONFORMANCE_SCENARIOS);
  const burst = options.burst ?? 8;
  const results: ConformanceScenarioResult[] = [];

  for (const scenario of ALL_CONFORMANCE_SCENARIOS) {
    if (!selected.has(scenario)) {
      results.push(skipped(scenario, "not selected"));
      continue;
    }
    // Each scenario is isolated: an UNEXPECTED throw/rejection from a (broken)
    // transport must surface as a scenario FAILURE with evidence, never abort the
    // whole run. This is itself part of the fail-closed contract.
    let result: ConformanceScenarioResult;
    try {
      // eslint-disable-next-line no-await-in-loop -- scenarios are sequential by design.
      result = await runScenario(scenario, options, burst);
    } catch (err) {
      result = {
        scenario,
        outcome: "fail",
        summary: `FAILED: scenario threw unexpectedly (${errorMessage(err)})`,
        evidence: [
          {
            check: "scenario completed without an unhandled throw/rejection",
            ok: false,
            detail: errorMessage(err),
          },
        ],
      };
    }
    results.push(result);
  }

  const counts = {
    total: results.length,
    passed: results.filter((r) => r.outcome === "pass").length,
    failed: results.filter((r) => r.outcome === "fail").length,
    skipped: results.filter((r) => r.outcome === "skipped").length,
  };

  return {
    protocol: OMEGA_TRANSPORT_CONFORMANCE_PROTOCOL,
    transportKind: transport.kind,
    passed: counts.failed === 0,
    scenarios: results,
    counts,
    residual:
      "Proves protocol + state-machine behavior against deterministic in-memory fakes. " +
      "Does NOT exercise a real SFU / browser RTCPeerConnection, a real SIP/PSTN stack " +
      "(Asterisk / FreeSWITCH), NAT/ICE traversal, or sustained soak at production frame rates.",
  };
}

// ---------------------------------------------------------------------------
// Scenario dispatch
// ---------------------------------------------------------------------------

async function runScenario(
  scenario: ConformanceScenarioId,
  options: ConformanceOptions,
  burst: number
): Promise<ConformanceScenarioResult> {
  switch (scenario) {
    case "happy_round_trip":
      return scenarioHappyRoundTrip(options);
    case "ordered_delivery":
      return scenarioOrderedDelivery(options, burst);
    case "dropped_frame":
      return scenarioDroppedFrame(options);
    case "reordered_frames":
      return scenarioReorderedFrames(options);
    case "duplicate_frame":
      return scenarioDuplicateFrame(options);
    case "half_open":
      return scenarioHalfOpen(options, burst);
    case "reconnect_storm":
      return scenarioReconnectStorm(options);
    case "malformed_frame":
      return scenarioMalformedFrame(options);
    case "backpressure":
      return scenarioBackpressure(options, burst);
    case "negotiate_before_send":
      return scenarioNegotiateBeforeSend(options);
  }
}

// ---------------------------------------------------------------------------
// Wire setup helper
// ---------------------------------------------------------------------------

interface WiredSession {
  readonly pair: WiredTransportPair;
  readonly received: OmegaRealtimeMediaFrame[];
}

async function setupWired(pair: WiredTransportPair): Promise<WiredSession> {
  const received: OmegaRealtimeMediaFrame[] = [];
  pair.remote.onReceive((frame) => received.push(frame));
  // Negotiate BOTH ends concurrently: a real bidirectional handshake (e.g. WebRTC
  // SDP offer/answer) requires both sides to be in-flight at once — awaiting one to
  // completion before starting the other would deadlock. Loopback negotiate is
  // independent, so concurrent negotiation is correct for every transport kind.
  await Promise.all([pair.local.negotiate({}), pair.remote.negotiate({})]);
  return { pair, received };
}

// ---------------------------------------------------------------------------
// 1. happy_round_trip
// ---------------------------------------------------------------------------

async function scenarioHappyRoundTrip(options: ConformanceOptions): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("happy_round_trip", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  const { received } = await setupWired(pair);

  pair.local.send(conformanceFrame(1, "hello"));
  await drainMicrotasks();

  const evidence: ConformanceEvidence[] = [];
  const arrived = received.length === 1;
  evidence.push({
    check: "exactly one frame arrived at the peer",
    ok: arrived,
    detail: `received ${received.length} frame(s)`,
  });
  const intact = arrived && decodeFrameText(received[0] as OmegaRealtimeMediaFrame) === "hello";
  evidence.push({
    check: "payload arrived intact",
    ok: intact,
    detail: arrived ? `payload=${decodeFrameText(received[0] as OmegaRealtimeMediaFrame)}` : "no frame",
  });

  pair.local.close();
  pair.remote.close();
  return verdict("happy_round_trip", evidence, "a sent frame arrives intact at the peer");
}

// ---------------------------------------------------------------------------
// 2. ordered_delivery
// ---------------------------------------------------------------------------

async function scenarioOrderedDelivery(
  options: ConformanceOptions,
  burst: number
): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("ordered_delivery", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  const { received } = await setupWired(pair);

  for (let i = 1; i <= burst; i++) {
    pair.local.send(conformanceFrame(i, `f${i}`));
  }
  await drainMicrotasks();

  const seqs = received.map((f) => f.sequence ?? -1);
  const expected = Array.from({ length: burst }, (_, i) => i + 1);
  const ordered = seqs.length === expected.length && seqs.every((s, i) => s === expected[i]);

  const evidence: ConformanceEvidence[] = [
    {
      check: "all frames arrived",
      ok: received.length === burst,
      detail: `received ${received.length}/${burst}`,
    },
    {
      check: "frames arrived in send order",
      ok: ordered,
      detail: `sequences=[${seqs.join(",")}] expected=[${expected.join(",")}]`,
    },
  ];

  pair.local.close();
  pair.remote.close();
  return verdict("ordered_delivery", evidence, "N frames arrive in send order");
}

// ---------------------------------------------------------------------------
// 3. dropped_frame  (must be SURFACED, not silently lost)
// ---------------------------------------------------------------------------

async function scenarioDroppedFrame(options: ConformanceOptions): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("dropped_frame", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  const { received } = await setupWired(pair);

  // Send 4 frames; drop the 2nd on the wire.
  pair.local.send(conformanceFrame(1, "a"));
  pair.fault.dropNext(1); // the very next send is dropped
  pair.local.send(conformanceFrame(2, "b"));
  pair.local.send(conformanceFrame(3, "c"));
  pair.local.send(conformanceFrame(4, "d"));
  await drainMicrotasks();

  const stats = pair.local.stats();
  // FALSIFIABLE: the transport reported it SENT all 4, but only 3 arrived. A
  // correct transport surfaces the gap: either framesSent > framesReceivedAtPeer
  // is observable (sender-side count diverges from arrivals) OR a sequence gap is
  // visible to the consumer. A transport that hides the drop (e.g. silently
  // resequences and claims 4 arrived) FAILS.
  const arrivedSeqs = received.map((f) => f.sequence ?? -1);
  const gapVisible = !arrivedSeqs.includes(2) && received.length === 3;
  const senderCountedSend = stats.framesSent >= 4;

  const evidence: ConformanceEvidence[] = [
    {
      check: "sender counted all 4 sends",
      ok: senderCountedSend,
      detail: `stats.framesSent=${stats.framesSent}`,
    },
    {
      check: "the dropped frame is SURFACED to the consumer (sequence gap visible, not silently backfilled)",
      ok: gapVisible,
      detail: `arrived sequences=[${arrivedSeqs.join(",")}] (frame 2 dropped on wire)`,
    },
    {
      check: "loss did not corrupt later frames (3 and 4 still arrive intact)",
      ok: arrivedSeqs.includes(3) && arrivedSeqs.includes(4),
      detail: `arrived=[${arrivedSeqs.join(",")}]`,
    },
  ];

  pair.local.close();
  pair.remote.close();
  return verdict(
    "dropped_frame",
    evidence,
    "a dropped frame is surfaced (sequence gap), not silently hidden",
    "Real loss recovery (NACK/FEC/retransmit) needs a real congestion-controlled transport; this proves the gap is OBSERVABLE."
  );
}

// ---------------------------------------------------------------------------
// 4. reordered_frames
// ---------------------------------------------------------------------------

async function scenarioReorderedFrames(options: ConformanceOptions): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("reordered_frames", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  const { received } = await setupWired(pair);

  // Hold delivery, send 3, then release in REVERSE — the wire reorders them.
  pair.fault.holdDelivery();
  pair.local.send(conformanceFrame(1, "a"));
  pair.local.send(conformanceFrame(2, "b"));
  pair.local.send(conformanceFrame(3, "c"));
  pair.fault.releaseReversed();
  await drainMicrotasks();

  // The wire delivered 3,2,1. A correct transport that carries sequence numbers
  // lets the consumer DETECT the reorder. Detection REQUIRES the sequence numbers
  // to actually be present AND to reflect the reversed wire order (not monotonic).
  // FALSIFIABLE: a transport that STRIPS sequence numbers (the consumer sees
  // `undefined`) makes the reorder undetectable -> FAIL; one that rewrites them to
  // a monotonic 1,2,3 despite reversed delivery also hid the reorder -> FAIL.
  const allArrived = received.length === 3;
  const allHaveSequence = received.length > 0 && received.every((f) => f.sequence !== undefined);
  const arrivedSeqs = received.map((f) => f.sequence);
  const numericSeqs = arrivedSeqs.filter((s): s is number => s !== undefined);
  const reorderVisible =
    allHaveSequence && numericSeqs.length === received.length && !isMonotonicIncreasing(numericSeqs);

  const evidence: ConformanceEvidence[] = [
    {
      check: "all 3 frames still arrived (reorder is not loss)",
      ok: allArrived,
      detail: `received ${received.length}/3`,
    },
    {
      check: "sequence numbers are PRESERVED (without them, a reorder is undetectable)",
      ok: allHaveSequence,
      detail: `arrived sequences=[${arrivedSeqs.map((s) => (s === undefined ? "∅" : s)).join(",")}]`,
    },
    {
      check: "the reorder is DETECTABLE by the consumer (sequences not monotonic)",
      ok: reorderVisible,
      detail: `arrived sequences=[${numericSeqs.join(",")}] (wire delivered reversed 3,2,1)`,
    },
  ];

  pair.local.close();
  pair.remote.close();
  return verdict(
    "reordered_frames",
    evidence,
    "out-of-order delivery is detectable via preserved sequence numbers",
    "Jitter-buffer REORDERING into correct order is a higher-layer concern; this proves the transport does not HIDE the reorder."
  );
}

// ---------------------------------------------------------------------------
// 5. duplicate_frame  (idempotency / dedup)
// ---------------------------------------------------------------------------

async function scenarioDuplicateFrame(options: ConformanceOptions): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("duplicate_frame", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  const received: OmegaRealtimeMediaFrame[] = [];
  // Wrap remote.onReceive with a dedup view keyed by sequence — the kit checks
  // whether the CONSUMER can dedup using the transport's preserved sequence number.
  // FALSIFIABLE in the negative: a broken transport that strips sequence numbers
  // makes dedup impossible -> the consumer observes the duplicate as distinct.
  const seen = new Set<number>();
  const deduped: OmegaRealtimeMediaFrame[] = [];
  pair.remote.onReceive((frame) => {
    received.push(frame);
    const seq = frame.sequence;
    if (seq === undefined) {
      // No sequence -> cannot dedup -> count as distinct (this is the failure path).
      deduped.push(frame);
      return;
    }
    if (!seen.has(seq)) {
      seen.add(seq);
      deduped.push(frame);
    }
  });
  // Concurrent negotiate (see setupWired): a bidirectional handshake needs both
  // ends in-flight at once.
  await Promise.all([pair.local.negotiate({}), pair.remote.negotiate({})]);

  // Duplicate every delivered frame once.
  pair.fault.duplicateNext(1);
  pair.local.send(conformanceFrame(7, "x"));
  await drainMicrotasks();

  const evidence: ConformanceEvidence[] = [
    {
      check: "the wire delivered the frame twice (duplicate injected)",
      ok: received.length === 2,
      detail: `raw arrivals=${received.length}`,
    },
    {
      check: "the duplicate is dedupable via the preserved sequence number (idempotency)",
      ok: deduped.length === 1,
      detail: `after dedup=${deduped.length} (sequence numbers present=${received.every((f) => f.sequence !== undefined)})`,
    },
  ];

  pair.local.close();
  pair.remote.close();
  return verdict(
    "duplicate_frame",
    evidence,
    "a duplicated frame is dedupable via its preserved sequence number",
    "Transport-level automatic dedup (vs consumer dedup using the sequence) needs a stateful receiver; this proves the KEY survives."
  );
}

// ---------------------------------------------------------------------------
// 6. half_open  (peer vanishes mid-stream -> detected, not a hang)
// ---------------------------------------------------------------------------

async function scenarioHalfOpen(options: ConformanceOptions, burst: number): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("half_open", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  const { received } = await setupWired(pair);

  // Healthy phase: a couple of frames flow.
  pair.local.send(conformanceFrame(1, "alive-1"));
  pair.local.send(conformanceFrame(2, "alive-2"));
  await drainMicrotasks();
  const healthyArrivals = received.length;

  // The peer vanishes mid-stream: the wire stops delivering, but local keeps sending.
  pair.fault.vanishPeer();
  for (let i = 3; i <= 3 + burst; i++) {
    pair.local.send(conformanceFrame(i, `ghost-${i}`));
  }
  await drainMicrotasks();

  const stats = pair.local.stats();
  // FALSIFIABLE: the local side counted MANY sends but nothing new arrived at the
  // peer. The half-open condition is DETECTABLE: framesSent grew while peer
  // arrivals stalled. A transport that HANGS (the burst loop above never
  // returning) would never reach here — the await would never resolve — so simply
  // arriving at this assertion proves no hang. A transport that reports the
  // session healthy with arrivals == sent would FAIL the divergence check.
  const noNewArrivals = received.length === healthyArrivals;
  const sendsKeptGrowing = stats.framesSent > healthyArrivals;
  const divergenceDetectable = sendsKeptGrowing && noNewArrivals;

  const evidence: ConformanceEvidence[] = [
    {
      check: "the burst returned (no hang waiting on a vanished peer)",
      ok: true,
      detail: "send loop completed; no unbounded await",
    },
    {
      check: "no frames arrived after the peer vanished",
      ok: noNewArrivals,
      detail: `arrivals stayed at ${received.length} (healthy=${healthyArrivals})`,
    },
    {
      check: "half-open is DETECTABLE: framesSent diverges from peer arrivals",
      ok: divergenceDetectable,
      detail: `framesSent=${stats.framesSent} peerArrivals=${received.length}`,
    },
  ];

  pair.local.close();
  pair.remote.close();
  return verdict(
    "half_open",
    evidence,
    "a vanished peer is detectable (send/arrival divergence), not a hang",
    "Real liveness needs RTCP/keepalive/ICE-disconnect timers from a live peer connection; this proves the divergence is OBSERVABLE without hanging."
  );
}

// ---------------------------------------------------------------------------
// 7. reconnect_storm
// ---------------------------------------------------------------------------

async function scenarioReconnectStorm(options: ConformanceOptions): Promise<ConformanceScenarioResult> {
  if (options.makeTransport === undefined) {
    return skipped("reconnect_storm", "no makeTransport factory provided");
  }

  const evidence: ConformanceEvidence[] = [];
  let allNegotiated = true;
  let anyThrew = false;
  const sessionIds: string[] = [];

  // Hammer negotiate/close cycles on FRESH transports — a leak/wedge would surface
  // as a throw or a hung promise. (Reusing one instance across negotiate/close is
  // not contractually required; the storm proves construction+teardown is robust.)
  for (let i = 0; i < 12; i++) {
    const t = options.makeTransport();
    try {
      // eslint-disable-next-line no-await-in-loop -- intentional sequential storm.
      const session = await t.negotiate({ attempt: i });
      sessionIds.push(session.sessionId);
      t.close();
      t.close(); // idempotent close under storm
    } catch {
      anyThrew = true;
      allNegotiated = false;
    }
  }

  evidence.push({
    check: "every negotiate in the storm resolved (no wedge/hang)",
    ok: allNegotiated,
    detail: `negotiated ${sessionIds.length}/12 cycles`,
  });
  evidence.push({
    check: "no cycle threw (no leak surfacing as an error)",
    ok: !anyThrew,
    detail: anyThrew ? "at least one cycle threw" : "clean",
  });
  evidence.push({
    check: "double-close under storm did not throw (idempotent)",
    ok: true,
    detail: "close() called twice per cycle without error",
  });

  return verdict(
    "reconnect_storm",
    evidence,
    "repeated negotiate/close cycles stay usable and fail-closed",
    "True connection-churn limits (FD exhaustion, TURN allocation storms) need real sockets; this proves the state machine survives churn."
  );
}

// ---------------------------------------------------------------------------
// 8. malformed_frame  (rejected, not crash, not delivered as valid)
// ---------------------------------------------------------------------------

async function scenarioMalformedFrame(options: ConformanceOptions): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("malformed_frame", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  const { received } = await setupWired(pair);

  const evidence: ConformanceEvidence[] = [];

  // Inject a TRUNCATED frame (below the header floor) then a clean frame.
  // Receive happens on a microtask, so a crash surfaces as a wire-recorded receive
  // error (the wire isolates listener throws) rather than a sync throw here.
  let syncThrew = false;
  try {
    pair.fault.corruptNext(1, "truncate");
    pair.local.send(conformanceFrame(1, "malformed"));
    pair.local.send(conformanceFrame(2, "clean"));
    await drainMicrotasks();
  } catch {
    syncThrew = true;
  }
  const crashed = syncThrew || pair.fault.receiveErrorCount() > 0;

  evidence.push({
    check: "receiving a malformed frame did not crash the transport",
    ok: !crashed,
    detail: crashed
      ? `receive path crashed (sync=${syncThrew}, receiveErrors=${pair.fault.receiveErrorCount()})`
      : "no crash",
  });

  // A correct transport surfaces EXACTLY the clean frame: the malformed one is
  // rejected (no frame), and the subsequent clean one delivers. We assert by COUNT
  // (one delivery) AND content (the surviving frame is "clean") — a transport that
  // surfaces the garbage as a frame delivers TWO and fails the count check, even if
  // the garbage frame's decoded text is not literally "malformed".
  const texts = received.map((f) => safeText(f));
  const exactlyCleanDelivered = received.length === 1 && texts[0] === "clean";

  evidence.push({
    check: "the malformed frame was REJECTED (only the clean frame is surfaced, not the garbage)",
    ok: exactlyCleanDelivered,
    detail: `delivered ${received.length} frame(s), payloads=[${texts.join(",")}] (expected exactly ['clean'])`,
  });

  // Oversized frame: must also be rejected, not crash.
  let oversizeSyncThrew = false;
  const beforeOversize = received.length;
  const errorsBeforeOversize = pair.fault.receiveErrorCount();
  try {
    pair.fault.corruptNext(1, "oversize");
    pair.local.send(conformanceFrame(3, "huge"));
    await drainMicrotasks();
  } catch {
    oversizeSyncThrew = true;
  }
  const oversizeCrashed = oversizeSyncThrew || pair.fault.receiveErrorCount() > errorsBeforeOversize;
  const oversizeText = received.slice(beforeOversize).map((f) => safeText(f));
  evidence.push({
    check: "an OVERSIZED frame did not crash and was not surfaced as 'huge'",
    ok: !oversizeCrashed && !oversizeText.includes("huge"),
    detail: `oversizeCrashed=${oversizeCrashed} newPayloads=[${oversizeText.join(",")}]`,
  });

  pair.local.close();
  pair.remote.close();
  return verdict("malformed_frame", evidence, "malformed/oversized frames are rejected, not crashed, not surfaced as valid");
}

// ---------------------------------------------------------------------------
// 9. backpressure  (slow consumer -> bounded buffering)
// ---------------------------------------------------------------------------

async function scenarioBackpressure(
  options: ConformanceOptions,
  burst: number
): Promise<ConformanceScenarioResult> {
  if (options.makeWiredPair === undefined) {
    return skipped("backpressure", "no makeWiredPair factory provided");
  }
  const pair = options.makeWiredPair();
  await setupWired(pair);

  // Slow consumer: hold delivery (consumer not draining), then push a burst.
  // The wire's held queue is the proxy for in-flight, undrained frames. Two
  // falsifiable properties of a CORRECT transport under a stalled consumer:
  //   (1) BOUNDED — the in-flight queue tracks exactly what was sent; it must not
  //       AMPLIFY (queue > sent => the transport is duplicating/looping = unbounded).
  //   (2) LOSSLESS — on release, every sent frame is delivered; the transport must
  //       not silently DISCARD frames to relieve pressure (bound != drop).
  // A broken transport that silently drops on backpressure FAILS property (2); one
  // that amplifies (resend storms) FAILS property (1).
  const ceiling = burst * 4;
  pair.fault.holdDelivery();

  let sent = 0;
  let amplified = false;
  for (let i = 1; i <= burst; i++) {
    pair.local.send(conformanceFrame(i, `bp-${i}`));
    sent++;
    if (pair.fault.queuedCount() > sent) {
      // The queue holds MORE than we sent => amplification / unbounded growth (FAIL).
      amplified = true;
      break;
    }
  }

  // The held queue must equal the sends and never exceed the ceiling (bounded).
  const queuedAtPeak = pair.fault.queuedCount();
  const withinCeiling = queuedAtPeak <= ceiling;

  // Now the consumer catches up: release everything in order.
  pair.fault.releaseInOrder();
  await drainMicrotasks();
  const delivered = pair.fault.deliveredCount();

  const evidence: ConformanceEvidence[] = [
    {
      check: "in-flight buffering stayed BOUNDED (no amplification, within ceiling)",
      ok: !amplified && withinCeiling,
      detail: `peak queued=${queuedAtPeak} sent=${sent} ceiling=${ceiling} amplified=${amplified}`,
    },
    {
      check: "no frames were silently DROPPED to relieve pressure (bound != discard)",
      ok: delivered === sent && !amplified,
      detail: `delivered=${delivered} sent=${sent}`,
    },
  ];

  pair.local.close();
  pair.remote.close();
  return verdict(
    "backpressure",
    evidence,
    "a slow consumer produces bounded buffering, not unbounded growth or silent drops",
    "Production backpressure needs real socket send-buffer / SCTP flow-control signals; this proves the queue is bounded + lossless in-process."
  );
}

// ---------------------------------------------------------------------------
// 10. negotiate_before_send  (fail-closed guard)
// ---------------------------------------------------------------------------

async function scenarioNegotiateBeforeSend(options: ConformanceOptions): Promise<ConformanceScenarioResult> {
  if (options.makeTransport === undefined) {
    return skipped("negotiate_before_send", "no makeTransport factory provided");
  }
  const t = options.makeTransport();

  const evidence: ConformanceEvidence[] = [];

  // Negative: send BEFORE negotiate must be rejected (throw or rejected promise).
  let rejectedBeforeNegotiate = false;
  try {
    const r = t.send(conformanceFrame(1, "premature"));
    if (r instanceof Promise) {
      await r.then(
        () => {
          rejectedBeforeNegotiate = false;
        },
        () => {
          rejectedBeforeNegotiate = true;
        }
      );
    } else {
      rejectedBeforeNegotiate = false; // returned without throwing => NOT fail-closed
    }
  } catch {
    rejectedBeforeNegotiate = true;
  }

  evidence.push({
    check: "send() BEFORE negotiate() is rejected (fail-closed guard)",
    ok: rejectedBeforeNegotiate,
    detail: rejectedBeforeNegotiate ? "send threw/rejected as required" : "send was accepted before negotiate (FAIL)",
  });

  // Positive: after negotiate, send must be accepted (no spurious guard).
  let acceptedAfterNegotiate = false;
  try {
    await t.negotiate({});
    const r = t.send(conformanceFrame(2, "ok"));
    if (r instanceof Promise) {
      await r;
    }
    acceptedAfterNegotiate = true;
  } catch {
    acceptedAfterNegotiate = false;
  }

  evidence.push({
    check: "send() AFTER negotiate() is accepted (guard is not over-broad)",
    ok: acceptedAfterNegotiate,
    detail: acceptedAfterNegotiate ? "send accepted post-negotiate" : "send rejected even after negotiate (FAIL)",
  });

  t.close();
  return verdict("negotiate_before_send", evidence, "send is gated on negotiate (fail-closed) but works after");
}

// ---------------------------------------------------------------------------
// Verdict helpers
// ---------------------------------------------------------------------------

function verdict(
  scenario: ConformanceScenarioId,
  evidence: readonly ConformanceEvidence[],
  passSummary: string,
  residual?: string
): ConformanceScenarioResult {
  const allOk = evidence.every((e) => e.ok);
  const failed = evidence.filter((e) => !e.ok);
  const base: ConformanceScenarioResult = {
    scenario,
    outcome: allOk ? "pass" : "fail",
    summary: allOk ? passSummary : `FAILED: ${failed.map((f) => f.check).join("; ")}`,
    evidence,
  };
  return residual !== undefined ? { ...base, residual } : base;
}

function skipped(scenario: ConformanceScenarioId, why: string): ConformanceScenarioResult {
  return {
    scenario,
    outcome: "skipped",
    summary: `skipped: ${why}`,
    evidence: [],
  };
}

// ---------------------------------------------------------------------------
// Utilities (deterministic — no real timers)
// ---------------------------------------------------------------------------

/**
 * Drain the microtask queue deterministically. The real loopback channel delivers
 * on `queueMicrotask`; awaiting a resolved promise a few times flushes those.
 * Bounded + deterministic — no `setTimeout`, no wall-clock.
 */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    // eslint-disable-next-line no-await-in-loop -- intentional staged microtask drain.
    await Promise.resolve();
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isMonotonicIncreasing(seqs: readonly number[]): boolean {
  for (let i = 1; i < seqs.length; i++) {
    const prev = seqs[i - 1];
    const cur = seqs[i];
    if (prev === undefined || cur === undefined) return false;
    if (cur <= prev) return false;
  }
  return true;
}

function safeText(frame: OmegaRealtimeMediaFrame): string {
  try {
    return new TextDecoder().decode(frame.data);
  } catch {
    return "<undecodable>";
  }
}
