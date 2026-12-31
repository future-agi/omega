import { maskKnownCredentialValues } from "./provider-secret-mask.js";
import { ownField } from "./own-fields.js";
import { coreRefusalKind, markCoreRefusal } from "./refusal-provenance.js";
import { AsyncLocalStorage } from "node:async_hooks";
// The typed-root rebuild is registered by model-provider-http-error.ts (which imports this module): no import cycle.

/** Initial final-response transport evidence, never a billing decision or body-derived identity. */
export type OneKeyGatewayEvidence = {
  readonly dispatched: true | false | "unknown";
  /** Non-enumerable local replay veto for the internal resend; not a header or serialized identity. */
  readonly final?: true;
  /** Hidden replay policy for a classified terminal refusal; not a billing fact. */
  readonly replayForbidden?: true;
  /** Hidden capability for runtime context refit only; never general replay permission. */
  readonly contextRefit?: "http400-authoritative-false";
  /** Hidden: the provider refused the call and the gateway charged nothing for it. `dispatched` stays what the header said. */
  readonly refusedUncharged?: true;
  readonly requestId?: string;
  readonly clientRequestId?: string;
};

/**
 * Read only the three gateway response headers. Fetch Headers combines duplicate fields with commas;
 * even identical combined values are invalid. Only HTTP optional whitespace (SP/HTAB) is ignored.
 * A custom transport that collapses duplicates must reject/preserve them before constructing Headers:
 * this API cannot recover cardinality a transport has already discarded. Hidden/CORS headers are unknown.
 * Known credential spellings are omitted from IDs rather than turning a redaction marker into an identity.
 */
export function readOneKeyGatewayEvidence(headers: Headers): OneKeyGatewayEvidence {
  const dispatched = headers.get("x-agentcc-dispatched")?.replace(/^[ \t]+|[ \t]+$/g, "");
  const requestId = safeIdentity(headers.get("x-agentcc-request-id"));
  const clientRequestId = safeIdentity(headers.get("x-agentcc-client-request-id"));
  return Object.freeze({
    dispatched: dispatched === "true" ? true : dispatched === "false" ? false : "unknown",
    ...(requestId !== undefined ? { requestId } : {}),
    ...(clientRequestId !== undefined ? { clientRequestId } : {})
  });
}

function safeIdentity(value: string | null): string | undefined {
  return value !== null && maskKnownCredentialValues(value) === value ? value : undefined;
}

// Only the one-key transport populates this map. Generic provider headers cannot manufacture gateway authority.
// Per-response/per-error identity also prevents cross-call leakage from shared providers and concurrent requests.
const snapshots = new WeakMap<object, OneKeyGatewayEvidence>();

// A physical chat send owns a fresh attempt identity before awaiting response headers. Each active
// invocation observes updates to that identity, not an irreversible "some response was unknown" bit.
// Only that attempt's authoritative non-final false headers release its provisional replay veto. A resend
// starts another identity, so the previous refusal cannot grant permission for an in-flight send.
interface GatewayReplayObserver {
  observe(attempt: object, evidence: OneKeyGatewayEvidence): void;
  terminal(purpose?: "context-refit"): OneKeyGatewayEvidence | undefined;
}
const gatewayReplayObservers = new AsyncLocalStorage<GatewayReplayObserver>();

/** @internal Invocation-owned authority; independent of a composite's declared billingSource. */
export function createOneKeyGatewayReplayScope(): {
  run<T>(work: () => T): T;
  iterate<T>(source: AsyncIterable<T>): AsyncIterable<T>;
  failure(error: unknown): unknown;
} {
  const attempts = new Map<object, OneKeyGatewayEvidence>();
  const terminal = (purpose?: "context-refit"): OneKeyGatewayEvidence | undefined => {
    let retained: OneKeyGatewayEvidence | undefined;
    // A refittable false refusal cannot hide a different dispatched/uncertain/final attempt.
    for (const evidence of attempts.values()) if (replayForbiddenEvidence(evidence, purpose)) retained = evidence;
    return retained;
  };
  const run = <T>(work: () => T): T => {
    const parent = gatewayReplayObservers.getStore();
    return gatewayReplayObservers.run({
      observe(attempt, evidence) {
        if (replayForbiddenEvidence(evidence)) attempts.set(attempt, evidence);
        else attempts.delete(attempt);
        parent?.observe(attempt, evidence);
      },
      terminal: (purpose) => terminal(purpose) ?? parent?.terminal(purpose)
    }, work);
  };
  return {
    run,
    async *iterate<T>(source: AsyncIterable<T>): AsyncIterable<T> {
      const iterator = run(() => source[Symbol.asyncIterator]());
      let done = false;
      try {
        while (true) {
          const next = await run(() => iterator.next());
          if (next.done === true) { done = true; return; }
          yield next.value;
        }
      } finally {
        if (!done && iterator.return !== undefined) await run(() => iterator.return!());
      }
    },
    failure(error) {
      // Check error-owned authority separately from the ambient gate. An ambient veto must be
      // attached to a replacement error before it leaves this invocation, not just returned unbound.
      // Preserve a stronger attempt when the outgoing error carries only refit permission.
      // This is retention, not consumption: composites still use the default terminal gate.
      const strict = terminal("context-refit");
      if (strict !== undefined && !hasOneKeyReplayForbiddenEvidence(error, "context-refit")) return oneKeyGatewayFailure(error, strict);
      return hasOneKeyReplayForbiddenEvidence(error) ? error : oneKeyGatewayFailure(error, terminal());
    }
  };
}

/**
 * @internal A record of the one-key attempts that a repeated unit of work (a retried workflow step) starts, one `run` per
 * repetition. The caller reads `forbidden()` to decide whether to repeat the work. Inner gates during a repetition see the
 * attempts earlier repetitions retained, never those of the current one, so separate requests within one repetition do not
 * veto each other's resends; the enclosing scope receives every attempt as usual.
 */
export function createOneKeyGatewayAttemptRecord(): {
  run<T>(work: () => T): T;
  forbidden(): boolean;
} {
  const attempts = new Map<object, { evidence: OneKeyGatewayEvidence; repetition: number }>();
  let repetitions = 0;
  const earlier = (repetition: number, purpose?: "context-refit"): OneKeyGatewayEvidence | undefined => {
    let retained: OneKeyGatewayEvidence | undefined;
    for (const entry of attempts.values()) if (entry.repetition < repetition && replayForbiddenEvidence(entry.evidence, purpose)) retained = entry.evidence;
    return retained;
  };
  return {
    run<T>(work: () => T): T {
      const parent = gatewayReplayObservers.getStore();
      const repetition = repetitions++;
      return gatewayReplayObservers.run({
        observe(attempt, evidence) {
          if (replayForbiddenEvidence(evidence)) attempts.set(attempt, { evidence, repetition });
          else attempts.delete(attempt);
          parent?.observe(attempt, evidence);
        },
        terminal: (purpose) => earlier(repetition, purpose) ?? parent?.terminal(purpose)
      }, work);
    },
    forbidden: () => earlier(Number.POSITIVE_INFINITY) !== undefined
  };
}

const toolRetryOneKeyRecords = new WeakMap<object, () => boolean>();

/** @internal Ties an afterTool `retry` callback to the one-key record of the tool call's executions. */
export function withToolRetryOneKeyRecord<T extends object>(retry: T, forbidden: () => boolean): T {
  toolRetryOneKeyRecords.set(retry, forbidden);
  return retry;
}

/** @internal Whether an execution of the tool call behind this afterTool `retry` callback may have sent a one-key request. */
export function toolRetryOneKeyForbidden(retry: object | undefined): boolean {
  return retry !== undefined && toolRetryOneKeyRecords.get(retry)?.() === true;
}

/** @internal Call ONLY at the physical managed chat send, never for catalogue/control-plane I/O. */
export function startOneKeyGatewayAttempt(maskDiagnostic: (text: string) => string): {
  response(evidence: OneKeyGatewayEvidence): void;
  settled(replayable: boolean, contextRefit?: "http400-authoritative-false"): OneKeyGatewayEvidence;
  /** The provider refused this send and the gateway charged nothing: it no longer forbids another one. */
  refusedUncharged(): OneKeyGatewayEvidence;
  failure(error: unknown): unknown;
} {
  const attempt = {};
  let evidence: OneKeyGatewayEvidence = Object.freeze({ dispatched: "unknown" as const });
  let captured: OneKeyGatewayEvidence | undefined;
  diagnosticMasks.set(evidence, maskDiagnostic);
  // Retain the start-time observer even if transport completion runs in a different async context.
  const observer = gatewayReplayObservers.getStore();
  observer?.observe(attempt, evidence);
  return {
    response(answer) {
      captured = answer;
      // The authoritative header is the proof: body failure cannot create a vendor dispatch.
      // Final resend limits still apply; an incomplete body adds no policy veto of its own.
      evidence = answer;
      diagnosticMasks.set(evidence, maskDiagnostic);
      observer?.observe(attempt, evidence);
    },
    settled(replayable, contextRefit) {
      if (captured !== undefined) {
        // A COMPLETE classified terminal refusal has its own policy, independent of dispatch.
        // Never call settled(false) merely because a response body failed or was cancelled.
        if (!replayable && captured.dispatched === false && captured.final !== true) {
          const terminal = Object.defineProperty({ ...captured }, "replayForbidden", { value: true });
          if (contextRefit === "http400-authoritative-false") Object.defineProperty(terminal, "contextRefit", { value: contextRefit });
          evidence = Object.freeze(terminal);
        } else evidence = captured;
        diagnosticMasks.set(evidence, maskDiagnostic);
      }
      observer?.observe(attempt, evidence);
      return evidence;
    },
    refusedUncharged() {
      if (captured !== undefined && captured.final !== true && captured.dispatched === "unknown") {
        evidence = Object.freeze(Object.defineProperty({ ...captured }, "refusedUncharged", { value: true as const }));
        diagnosticMasks.set(evidence, maskDiagnostic);
      }
      observer?.observe(attempt, evidence);
      return evidence;
    },
    failure: (error) => hasOneKeyReplayForbiddenEvidence(error) ? error : oneKeyGatewayFailure(error, evidence)
  };
}

// The frozen evidence is shared by deadline Response wrappers. Credential spellings stay in a
// private closure, never on a Response, evidence object, error, or process-wide source registry.
const diagnosticMasks = new WeakMap<OneKeyGatewayEvidence, (text: string) => string>();

/** @internal Install once at the same transport boundary as the response evidence. */
export function captureOneKeyGatewayDiagnosticMask(response: Response, mask: (text: string) => string): void {
  const evidence = snapshots.get(response);
  if (evidence !== undefined && !diagnosticMasks.has(evidence)) diagnosticMasks.set(evidence, mask);
}

/** @internal Mask only diagnostics; successful model output and routing/status fields are not rewritten. */
export function maskOneKeyGatewayDiagnostic(text: string, evidence?: OneKeyGatewayEvidence): string {
  const mask = evidence === undefined ? undefined : diagnosticMasks.get(evidence);
  return (mask ?? maskKnownCredentialValues)(text);
}

/** Inspect an unexpected reason without modifying it. Withhold it entirely if masking would change
 * any observable diagnostic, an accessor fails, or a bounded inspection cannot establish safety.
 * Clean socket/timeout/cancellation reasons retain their identity and classifier fields.
 */
function gatewayDiagnosticIsSafe(error: unknown, evidence: OneKeyGatewayEvidence): boolean {
  const safe = (text: string): boolean => maskOneKeyGatewayDiagnostic(text, evidence) === text;
  try {
    if (!safe(String(error))) return false;
    const serialized = JSON.stringify(error);
    if (serialized !== undefined && !safe(serialized)) return false;
    const pending: unknown[] = [error];
    const seen = new WeakSet<object>();
    let visited = 0;
    while (pending.length > 0 && visited++ < 256) {
      const value = pending.pop();
      if (typeof value === "string") { if (!safe(value)) return false; continue; }
      if (typeof value === "function" || typeof value === "symbol") return false;
      if (value === null || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      const keys = new Set<PropertyKey>([...Reflect.ownKeys(value), "message", "name", "stack", "cause", "errors"]);
      if (keys.size > 256 || pending.length + keys.size > 256) return false;
      for (const key of keys) {
        if (!safe(String(key))) return false;
        pending.push(ownField(value, key));
      }
    }
    return pending.length === 0;
  } catch {
    return false;
  }
}

/** Rebuild only an owned HTTP root; diagnostic rejection must not erase its value-free classifiers. */
type WithheldGatewayHttpErrorFactory = (error: unknown, evidence: OneKeyGatewayEvidence) => Error | undefined;
let withheldGatewayHttpErrorFactory: WithheldGatewayHttpErrorFactory | undefined;
/** @internal Set once by model-provider-http-error.ts; an owned HTTP root cannot exist before that module loads. */
export function registerWithheldGatewayHttpError(factory: WithheldGatewayHttpErrorFactory): void {
  withheldGatewayHttpErrorFactory ??= factory;
}
function withheldGatewayHttpError(error: unknown, evidence: OneKeyGatewayEvidence): Error | undefined {
  try { return withheldGatewayHttpErrorFactory?.(error, evidence); } catch { return undefined; }
}

/** @internal Capture headers once, before body consumption; only the transport supplies final. */
export function captureOneKeyGatewayEvidence(response: Response, final = false): OneKeyGatewayEvidence {
  const previous = snapshots.get(response);
  if (previous !== undefined && (!final || previous.final === true)) return previous;
  const initial = previous ?? readOneKeyGatewayEvidence(response.headers);
  // Keep the public/serialized header snapshot unchanged while carrying local retry finality.
  const evidence: OneKeyGatewayEvidence = final
    ? Object.freeze(Object.defineProperty({ ...initial }, "final", { value: true })) : initial;
  // A reused Response may gain final authority, but never loses its original headers or diagnostic mask.
  const mask = diagnosticMasks.get(initial);
  if (mask !== undefined) diagnosticMasks.set(evidence, mask);
  snapshots.set(response, evidence);
  return evidence;
}

/** @internal Read a captured response/error without reparsing possibly mutated headers or inspecting a body. */
export function oneKeyGatewayEvidenceOf(value: unknown): OneKeyGatewayEvidence | undefined {
  return value !== null && (typeof value === "object" || typeof value === "function") ? snapshots.get(value) : undefined;
}

/**
 * @internal Captured gateway authority vetoes replay independently of caller classifiers.
 * A final false-dispatch response stays false for settlement, but is never another retry grant.
 * Match the dispatch classifier's bounded cause/aggregate walk; public lookalike fields do not count.
 */
export function isOneKeyReplayForbidden(error: unknown, purpose?: "context-refit"): boolean {
  // Only runtime's context-refit/correction path opts in; every automatic consumer omits purpose.
  return gatewayReplayObservers.getStore()?.terminal(purpose) !== undefined || hasOneKeyReplayForbiddenEvidence(error, purpose);
}

/**
 * @internal The strict form of the shared gate for a path that sends a request again after a failed one.
 * `prior` is the thrown error or the Response the failed request got. The form takes no purpose, so a
 * context-refit capability does not count; a dispatched, unknown or final attempt, a classified terminal
 * refusal and an ambient veto all forbid the resend, and the caller returns the original failure unchanged.
 */
export function isOneKeyResendForbidden(...prior: readonly unknown[]): boolean {
  return prior.some((entry) => {
    const evidence = oneKeyGatewayEvidenceOf(entry);
    return isOneKeyReplayForbidden(entry) || evidence?.dispatched === true || evidence?.final === true;
  });
}

function replayForbiddenEvidence(evidence: OneKeyGatewayEvidence, purpose?: "context-refit"): boolean {
  return evidence.final === true || oneKeyDispatchState(evidence) !== false || (evidence.replayForbidden === true
    && !(purpose === "context-refit" && evidence.contextRefit === "http400-authoritative-false"));
}

function hasOneKeyReplayForbiddenEvidence(error: unknown, purpose?: "context-refit"): boolean {
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let visited = 0;
  while (pending.length > 0 && visited++ < 32) {
    const entry = pending.shift();
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    const evidence = snapshots.get(entry);
    if (evidence !== undefined && replayForbiddenEvidence(evidence, purpose)) return true;
    try {
      const cause = ownField(entry, "cause");
      if (cause !== undefined) pending.push(cause);
      const errors = ownField(entry, "errors");
      if (Array.isArray(errors)) {
        if (errors.length > 32) return true;
        pending.push(...errors);
      }
    } catch {
      return true;
    }
  }
  return pending.length > 0;
}

/** @internal Response wrappers (masking/deadlines) carry the same frozen initial snapshot. */
export function carryOneKeyGatewayEvidence<T extends object>(source: object, target: T): T {
  carrySentHeaders(source, target);
  const evidence = snapshots.get(source);
  if (evidence !== undefined && !snapshots.has(target)) snapshots.set(target, evidence);
  return target;
}

/** @internal Expose evidence on errors as a non-replaceable readonly field, preserving snapshot identity. */
export function withOneKeyGatewayEvidence<T extends object>(target: T, evidence: OneKeyGatewayEvidence | undefined): T {
  if (evidence !== undefined && !snapshots.has(target)) {
    const frozen = Object.freeze(evidence);
    snapshots.set(target, frozen);
    Object.defineProperty(target, "gatewayEvidence", { value: frozen, enumerable: true });
  }
  return target;
}

/**
 * @internal Preserve transport authority on a later failure without mutating a caller/transport reason
 * (which may be frozen, primitive or reused by another call). Already-owned typed errors stay typed;
 * direct-vendor errors stay byte-for-byte the same value. Classifiers retain the original cause.
 */
function freezeMaskedGatewayCause(error: unknown): unknown {
  if (typeof error !== "object" || error === null) {
    return typeof error === "string" ? maskKnownCredentialValues(error) : error;
  }
  const name = ownField(error, "name");
  const message = ownField(error, "message");
  const code = ownField(error, "code");
  const status = ownField(error, "status");
  const snapshot: Record<string, unknown> = {
    name: typeof name === "string" ? maskKnownCredentialValues(name) : "Error",
    message: typeof message === "string" ? maskKnownCredentialValues(message) : ""
  };
  if (typeof code === "string" || typeof code === "number") snapshot.code = typeof code === "string" ? maskKnownCredentialValues(code) : code;
  if (typeof status === "number") snapshot.status = status;
  return Object.freeze(snapshot);
}

export function oneKeyGatewayFailure(error: unknown, evidence: OneKeyGatewayEvidence | undefined): unknown {
  if (evidence === undefined) return error;
  const kind = coreRefusalKind(error), keep = <T>(next: T): T => kind === undefined ? next : markCoreRefusal(next, kind); // a replacement keeps core's refusal
  if (!gatewayDiagnosticIsSafe(error, evidence)) {
    // Preserve sanitized typed classifiers even when an incomplete source withholds every string.
    const typed = withheldGatewayHttpError(error, evidence);
    if (typed !== undefined) return keep(typed);
    // Never retain the unsanitized reason as a cause or enumerable diagnostic field.
    return keep(withOneKeyGatewayEvidence(new Error("Gateway response diagnostic withheld."), evidence));
  }
  if (oneKeyGatewayEvidenceOf(error) === evidence) return error;
  return keep(withOneKeyGatewayEvidence(new Error("Gateway response processing failed.", { cause: freezeMaskedGatewayCause(error) }), evidence));
}

/**
 * @internal One scope per generate/stream invocation, never per shared provider. Observe only an
 * existing transport snapshot, before the deadline wrapper acquires the body reader. This also covers
 * failures in that wrapper before the adapter receives its Response. A resend's final response owns
 * the snapshot; an earlier in-flight refusal cannot leak its non-dispatch proof into later body errors.
 */
export function trackOneKeyGatewayResponse(fetchImpl: typeof fetch): {
  readonly fetch: typeof fetch;
  readonly failure: (error: unknown) => unknown;
} {
  let evidence: OneKeyGatewayEvidence | undefined;
  // The call-level HTTP deadline may replace a body-reader error with its own reason. Retain
  // the attempt in the adapter invocation too, including when no router/operation scope exists.
  // Authoritative false headers remove their attempt, so later body failures stay replayable.
  const gatewayReplay = createOneKeyGatewayReplayScope();
  return {
    fetch: ((input, init) => gatewayReplay.run(async () => {
      const response = await fetchImpl(input, init);
      evidence = oneKeyGatewayEvidenceOf(response);
      return response;
    })) as typeof fetch,
    failure: (error) => gatewayReplay.failure(oneKeyGatewayFailure(error, evidence))
  };
}
// Imported last (imports are hoisted) so the line numbers above stay put.
import { carrySentHeaders } from "./sent-key-mask.js";

/** @internal The dispatch state a replay decision reads: a call that was refused and not charged counts as one not sent. */
export function oneKeyDispatchState(evidence: OneKeyGatewayEvidence): true | false | "unknown" {
  return evidence.refusedUncharged === true ? false : evidence.dispatched;
}

/**
 * @internal Whether the gateway's headers say that it knows the charge of a call and that it is nothing. A gateway that does
 * not say so, a header that is there twice and any other amount are a no.
 */
export function gatewayChargedNothing(headers: Headers): boolean {
  return headers.get("x-agentcc-charge-known") === "true" && headers.get("x-agentcc-charge-billable") === "false"
    && NO_CHARGE.test(headers.get("x-agentcc-charge") ?? "");
}

/**
 * @internal Whether the gateway's headers say that a call was charged, or that this is not known. It only forbids a second
 * send, so it counts on any route. Without these headers it is a no.
 */
export function gatewayMayHaveCharged(headers: Headers): boolean {
  const known = headers.get("x-agentcc-charge-known"), charge = headers.get("x-agentcc-charge");
  return (known !== null && known !== "true") || (charge !== null && !NO_CHARGE.test(charge));
}
const NO_CHARGE = /^0(?:\.0+)?$/;

/** @internal Marks the error of a call that was charged, or may have been: no retry layer sends it again, which could pay twice. */
export function withChargeVeto<T extends Error>(charged: boolean, error: T): T {
  if (charged) Object.defineProperty(error, "replaySafe", { value: false, enumerable: true });
  return error;
}
