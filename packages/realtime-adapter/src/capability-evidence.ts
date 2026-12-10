import { createId, encodeRealtimeDataChannelCommand } from "@omega/core";
import type {
  JsonObject,
  RealtimeRoomMediaKind,
  RealtimeTransportBinding,
  RealtimeTransportCapabilities,
  RealtimeTransportDescriptor,
  RealtimeTransportProtocol
} from "@omega/core";
import type { OmegaRealtimeAdapterConformanceGate } from "./index.js";

/** One flag of {@link RealtimeTransportCapabilities}. */
export type OmegaRealtimeCapabilityName = keyof RealtimeTransportCapabilities;

/** What a conformance probe is asked to show works: one declared capability or one declared protocol. */
export type OmegaRealtimeConformanceProbeTarget =
  | { readonly kind: "capability"; readonly name: OmegaRealtimeCapabilityName }
  | { readonly kind: "protocol"; readonly name: RealtimeTransportProtocol };

/** What a probe is handed: the item to exercise, the descriptor that declared it, the binding and an abort signal. */
export interface OmegaRealtimeConformanceProbeContext {
  readonly target: OmegaRealtimeConformanceProbeTarget;
  readonly descriptor: RealtimeTransportDescriptor;
  /** The binding under test, when the run has one. */
  readonly binding?: RealtimeTransportBinding;
  /** Aborted when the probe runs past `probeTimeoutMs`. */
  readonly signal: AbortSignal;
}

/** A probe's answer: only `ok: true` passes its gate. */
export interface OmegaRealtimeConformanceProbeResult {
  /** `true` only when the probe exercised the capability or protocol and saw it work. */
  readonly ok: boolean;
  readonly summary?: string;
  /** Recorded on the gate; credential values in it are redacted like the rest of the report. */
  readonly evidence?: JsonObject;
}

/**
 * Executable evidence for one declared capability or protocol. The conformance run calls it once; a
 * result with `ok: true` passes that gate, anything else (`ok: false`, a throw, a timeout) fails it.
 */
export type OmegaRealtimeConformanceProbe = (
  context: OmegaRealtimeConformanceProbeContext
) => OmegaRealtimeConformanceProbeResult | Promise<OmegaRealtimeConformanceProbeResult>;

/** Probes keyed by capability flag, for `capabilityProbes`. */
export type OmegaRealtimeCapabilityProbes = Readonly<Partial<Record<OmegaRealtimeCapabilityName, OmegaRealtimeConformanceProbe>>>;
/** Probes keyed by protocol, for `protocolProbes`. */
export type OmegaRealtimeProtocolProbes = Readonly<Partial<Record<RealtimeTransportProtocol, OmegaRealtimeConformanceProbe>>>;

/** Every capability flag, in the order the conformance run reports them. */
export const OMEGA_REALTIME_CAPABILITY_NAMES: readonly OmegaRealtimeCapabilityName[] = [
  "audio",
  "video",
  "text",
  "data",
  "duplex",
  "browserClient",
  "serverWorkers",
  "telephony",
  "recording",
  "ingress",
  "egress",
  "handoff",
  "interruptionSignals"
];

/** How long one probe may run, in milliseconds, before its gate fails, when `probeTimeoutMs` is not set. */
export const DEFAULT_OMEGA_REALTIME_CONFORMANCE_PROBE_TIMEOUT_MS = 10_000;

/** What {@link realtimeCapabilityEvidenceGates} reads from a conformance run. */
export interface OmegaRealtimeCapabilityEvidenceInput {
  readonly descriptor: RealtimeTransportDescriptor;
  readonly binding?: RealtimeTransportBinding | undefined;
  readonly capabilityProbes?: OmegaRealtimeCapabilityProbes | undefined;
  readonly protocolProbes?: OmegaRealtimeProtocolProbes | undefined;
  readonly probeTimeoutMs?: number | undefined;
  /** Redacts credential values from text a probe returned or threw, before the gate summary embeds it. */
  readonly redactText?: ((text: string) => string) | undefined;
  /** The run's `interrupt_propagation` gate: the kit's own interrupt is the evidence for `interruptionSignals`. */
  readonly interruptGate?: OmegaRealtimeAdapterConformanceGate | undefined;
}

/**
 * One gate per declared capability (`capability_probe:<name>`) and per declared protocol
 * (`protocol_probe:<name>`). A declaration is only a claim: with no probe the gate is `unverified`, which
 * keeps the run from being `passed` and so from being ready.
 */
export async function realtimeCapabilityEvidenceGates(
  input: OmegaRealtimeCapabilityEvidenceInput
): Promise<OmegaRealtimeAdapterConformanceGate[]> {
  const timeoutMs = probeTimeout(input.probeTimeoutMs);
  const gates: OmegaRealtimeAdapterConformanceGate[] = [];
  for (const name of OMEGA_REALTIME_CAPABILITY_NAMES) {
    if (input.descriptor.capabilities[name] !== true) continue;
    const probe = input.capabilityProbes?.[name];
    if (probe === undefined && name === "interruptionSignals") {
      gates.push(interruptEvidenceGate(input.interruptGate));
      continue;
    }
    gates.push(await probeGate({ kind: "capability", name }, probe, input, timeoutMs));
  }
  for (const name of uniqueProtocols(input.descriptor.protocols)) {
    gates.push(await probeGate({ kind: "protocol", name }, input.protocolProbes?.[name], input, timeoutMs));
  }
  return gates;
}

/** Options for {@link createOmegaRealtimeMediaFrameProbe}. */
export interface OmegaRealtimeMediaFrameProbeOptions {
  /**
   * The kind the probe checks. A first frame that names another kind fails it; one that names no kind
   * is taken as this kind, as a frame source's frames are.
   */
  readonly kind: RealtimeRoomMediaKind;
  /**
   * Opens a fresh frame stream, for example a second subscription to the participant's track. The probe
   * reads the first frame and closes the stream; a binding's own media source is already consumed by the
   * session, so pass a new one.
   */
  readonly frames: () => AsyncIterable<unknown> | Iterable<unknown> | Promise<AsyncIterable<unknown> | Iterable<unknown>>;
  /** Fewest payload bytes the frame must carry when it has no `url`. @default 1 */
  readonly minBytes?: number;
}

/**
 * A probe for `audio` or `video`: one frame through a frame source. It passes when the first frame names
 * no kind other than `kind` and carries at least `minBytes` of data (or a `url`); an empty or ended
 * stream, another kind or a shorter payload fails it.
 */
export function createOmegaRealtimeMediaFrameProbe(options: OmegaRealtimeMediaFrameProbeOptions): OmegaRealtimeConformanceProbe {
  const minBytes = Math.max(1, Math.floor(options.minBytes ?? 1));
  return async ({ signal }) => {
    const source = await options.frames();
    const iterator = Symbol.asyncIterator in Object(source)
      ? (source as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      : (source as Iterable<unknown>)[Symbol.iterator]();
    try {
      const next = await Promise.race([
        Promise.resolve(iterator.next()),
        new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
      ]);
      if (next.done === true) {
        return { ok: false, summary: `the ${options.kind} frame source ended before its first frame` };
      }
      const frame = describeFrame(next.value);
      if (frame.kind !== undefined && frame.kind !== options.kind) {
        return { ok: false, summary: `the first frame is ${frame.kind}, not ${options.kind}`, evidence: frame.evidence };
      }
      if (frame.url === undefined && frame.bytes < minBytes) {
        return { ok: false, summary: `the first ${options.kind} frame carries ${frame.bytes} byte(s), fewer than ${minBytes}`, evidence: frame.evidence };
      }
      return {
        ok: true,
        summary: `one ${options.kind} frame of ${frame.url !== undefined ? "a url" : `${frame.bytes} byte(s)`} arrived`,
        evidence: frame.evidence
      };
    } finally {
      await Promise.resolve(iterator.return?.()).catch(() => undefined);
    }
  };
}

/** Options for {@link createOmegaRealtimeDataChannelProbe}. */
export interface OmegaRealtimeDataChannelProbeOptions {
  /**
   * The identity the probe's command comes from: one the adapter admits, such as the session's owner in
   * `allowedParticipantIdentities` or one `authorizeParticipant` accepts. Required, because a room closed to
   * everyone else admits no identity the probe could pick for itself; in a room opened with
   * `allowAnyParticipant: true` any identity is admitted.
   */
  readonly participantIdentity: string;
  /** The data-channel topic, when the adapter listens on one. */
  readonly topic?: string;
}

/**
 * A probe for `data-channel` and `data`: one command through the binding's data-channel adapter and its
 * answer through the room. It hands the adapter a `realtime.input.clear` command (which drops any pending
 * input) and passes when the adapter answers it with `realtime.command.ack` and the room's `publishData`
 * took the answer without an error. A `realtime.command.error` for the command fails it, even next to the
 * ack: the adapter sends one when publishing the ack threw. It shows the adapter and the room SDK's
 * publish call work together; it cannot see whether the vendor then delivered the bytes to other
 * participants.
 */
export function createOmegaRealtimeDataChannelProbe(options: OmegaRealtimeDataChannelProbeOptions): OmegaRealtimeConformanceProbe {
  const participantIdentity: unknown = options?.participantIdentity;
  if (typeof participantIdentity !== "string" || participantIdentity.trim() === "") {
    throw new TypeError(
      "createOmegaRealtimeDataChannelProbe: participantIdentity is required. Name an identity the adapter admits, " +
        "such as the session's owner in allowedParticipantIdentities or one authorizeParticipant accepts (any identity in a room opened with allowAnyParticipant: true)."
    );
  }
  return async ({ binding }) => {
    if (binding === undefined) {
      return { ok: false, summary: "the data-channel probe needs the binding under test" };
    }
    const requestId = createId("omega-conformance-probe"); // a random id, not the clock (port 4b: scripts/check-weak-identifiers.mjs)
    const replies = await binding.adapter.handleData(
      encodeRealtimeDataChannelCommand({ kind: "realtime.input.clear", id: requestId, reason: "omega-conformance-probe" }),
      {
        participant: { identity: participantIdentity },
        ...(options.topic !== undefined ? { topic: options.topic } : {})
      }
    );
    const kinds = replies.map((reply) => reply.kind);
    const acked = replies.some((reply) => reply.kind === "realtime.command.ack" && reply.requestId === requestId);
    // The bridge records the ack before the room publishes it; when that publish throws, it answers the
    // same request with a command error. An ack next to an error for the request never went out.
    const failure = replies.find((reply) => reply.kind === "realtime.command.error" && reply.requestId === requestId);
    if (acked && failure === undefined) {
      return { ok: true, summary: "a command reached the adapter and its ack went out through the room", evidence: { replyKinds: kinds } };
    }
    return {
      ok: false,
      summary: failure !== undefined
        ? `the adapter answered the command with an error: ${dataChannelErrorText(failure)}`
        : replies.length === 0
        ? "the adapter dropped the command (is the probe's participant identity admitted?)"
        : `the adapter answered ${kinds.join(", ")}, not an ack`,
      evidence: { replyKinds: kinds }
    };
  };
}

function dataChannelErrorText(reply: { readonly error?: JsonObject }): string {
  const message = reply.error?.["message"];
  const code = reply.error?.["code"];
  return typeof message === "string" && message.trim() !== ""
    ? message
    : typeof code === "string" ? code : "no message";
}

async function probeGate(
  target: OmegaRealtimeConformanceProbeTarget,
  probe: OmegaRealtimeConformanceProbe | undefined,
  input: OmegaRealtimeCapabilityEvidenceInput,
  timeoutMs: number
): Promise<OmegaRealtimeAdapterConformanceGate> {
  const word = target.kind === "capability" ? "capability" : "protocol";
  const id = `${word}_probe:${target.name}`;
  const label = `${target.kind === "capability" ? "Capability" : "Protocol"} Probe: ${target.name}`;
  if (probe === undefined) {
    return {
      id,
      label,
      status: "unverified",
      summary: target.kind === "capability"
        ? `Declared capability ${target.name} has no probe, so it is not verified. Pass capabilityProbes.${target.name}, or declare ${target.name}: false.`
        : `Declared protocol ${target.name} has no probe, so it is not verified. Pass protocolProbes["${target.name}"], or leave ${target.name} out of protocols.`,
      metadata: { target: target.kind, name: target.name, source: "none" }
    };
  }
  const startedAt = Date.now();
  const outcome = await runProbe(probe, {
    target,
    descriptor: input.descriptor,
    ...(input.binding !== undefined ? { binding: input.binding } : {})
  }, timeoutMs);
  const durationMs = Date.now() - startedAt;
  const probeSummary = outcome.summary !== undefined ? (input.redactText?.(outcome.summary) ?? outcome.summary) : undefined;
  const subject = `Declared ${word} ${target.name}`;
  return {
    id,
    label,
    status: outcome.ok ? "passed" : "failed",
    summary: outcome.ok
      ? `${subject} passed its probe${probeSummary !== undefined ? `: ${probeSummary}` : ""}.`
      : `${subject} failed its probe: ${probeSummary ?? "the probe returned ok: false"}.`,
    metadata: compact({
      target: target.kind,
      name: target.name,
      source: "probe",
      durationMs,
      evidence: outcome.evidence
    })
  };
}

function interruptEvidenceGate(interruptGate: OmegaRealtimeAdapterConformanceGate | undefined): OmegaRealtimeAdapterConformanceGate {
  const id = "capability_probe:interruptionSignals";
  const label = "Capability Probe: interruptionSignals";
  if (interruptGate?.status === "passed") {
    return {
      id,
      label,
      status: "passed",
      summary: `Declared capability interruptionSignals passed: ${interruptGate.summary}`,
      metadata: { target: "capability", name: "interruptionSignals", source: "interrupt_propagation" }
    };
  }
  if (interruptGate?.status === "failed") {
    return {
      id,
      label,
      status: "failed",
      summary: `Declared capability interruptionSignals failed: ${interruptGate.summary}`,
      metadata: { target: "capability", name: "interruptionSignals", source: "interrupt_propagation" }
    };
  }
  return {
    id,
    label,
    status: "unverified",
    summary: "Declared capability interruptionSignals is not verified: the run sent no interrupt (interrupt: false, or no interrupt sink and none required) and no probe was passed. Bind an interrupt sink, pass capabilityProbes.interruptionSignals, or declare interruptionSignals: false.",
    metadata: { target: "capability", name: "interruptionSignals", source: "none" }
  };
}

async function runProbe(
  probe: OmegaRealtimeConformanceProbe,
  context: Omit<OmegaRealtimeConformanceProbeContext, "signal">,
  timeoutMs: number
): Promise<{ readonly ok: boolean; readonly summary?: string; readonly evidence?: JsonObject }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`probe timed out after ${timeoutMs} ms`));
      resolve("timeout");
    }, timeoutMs);
  });
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => probe({ ...context, signal: controller.signal })),
      timedOut
    ]);
    if (result === "timeout") {
      return { ok: false, summary: `the probe did not finish within ${timeoutMs} ms` };
    }
    if (result === null || typeof result !== "object" || typeof (result as { ok?: unknown }).ok !== "boolean") {
      return { ok: false, summary: "the probe returned no { ok } result" };
    }
    const summary = typeof result.summary === "string" && result.summary.trim() !== "" ? result.summary.trim() : undefined;
    const evidence = isJsonObject(result.evidence) ? jsonSafe(result.evidence) : undefined;
    return {
      ok: result.ok === true,
      ...(summary !== undefined ? { summary } : {}),
      ...(evidence !== undefined ? { evidence } : {})
    };
  } catch (error) {
    return { ok: false, summary: `the probe threw: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function describeFrame(value: unknown): { readonly kind?: string; readonly url?: string; readonly bytes: number; readonly evidence: JsonObject } {
  const frame = value !== null && typeof value === "object" && !(value instanceof Uint8Array) && !(value instanceof ArrayBuffer)
    ? value as { readonly kind?: unknown; readonly data?: unknown; readonly url?: unknown; readonly mimeType?: unknown }
    : { data: value };
  const kind = typeof frame.kind === "string" ? frame.kind : undefined;
  const url = typeof frame.url === "string" && frame.url.trim() !== "" ? frame.url : undefined;
  const bytes = payloadBytes(frame.data);
  const mimeType = typeof frame.mimeType === "string" ? frame.mimeType : undefined;
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(url !== undefined ? { url } : {}),
    bytes,
    evidence: compact({ kind, bytes, mimeType, hasUrl: url !== undefined ? true : undefined })
  };
}

function payloadBytes(data: unknown): number {
  if (data instanceof Uint8Array) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (typeof data === "string") return data.length;
  return 0;
}

function probeTimeout(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_OMEGA_REALTIME_CONFORMANCE_PROBE_TIMEOUT_MS;
}

function uniqueProtocols(protocols: readonly RealtimeTransportProtocol[]): RealtimeTransportProtocol[] {
  return [...new Set(protocols)];
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonSafe(value: JsonObject): JsonObject | undefined {
  try {
    return JSON.parse(JSON.stringify(value)) as JsonObject;
  } catch {
    return undefined;
  }
}

function compact(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

/**
 * Why a run that stopped at `stoppedAt` (a failed `media_sources`) did not run a gate: it stops before it
 * polls stats, sends an interrupt or runs a probe.
 */
export function realtimeStoppedRunReason(stoppedAt: string): string {
  return `${stoppedAt} failed, so the run stopped before it polled stats, sent an interrupt or ran a probe.`;
}

/**
 * The probe gates of a run that stopped at `stoppedAt`: one `unverified` gate per declared capability,
 * `interruptionSignals` included, and per declared protocol. No probe ran; each gate says why.
 */
export function realtimeCapabilityGatesNotRun(
  descriptor: RealtimeTransportDescriptor,
  stoppedAt: string
): OmegaRealtimeAdapterConformanceGate[] {
  const reason = realtimeStoppedRunReason(stoppedAt);
  const gate = (target: OmegaRealtimeConformanceProbeTarget): OmegaRealtimeAdapterConformanceGate => ({
    id: `${target.kind}_probe:${target.name}`,
    label: `${target.kind === "capability" ? "Capability" : "Protocol"} Probe: ${target.name}`,
    status: "unverified",
    summary: `Declared ${target.kind} ${target.name} is not verified: ${reason}`,
    metadata: { target: target.kind, name: target.name, source: "none", stoppedAt }
  });
  return [
    ...OMEGA_REALTIME_CAPABILITY_NAMES.filter((name) => descriptor.capabilities[name] === true).map((name) => gate({ kind: "capability", name })),
    ...uniqueProtocols(descriptor.protocols).map((name) => gate({ kind: "protocol", name }))
  ];
}
