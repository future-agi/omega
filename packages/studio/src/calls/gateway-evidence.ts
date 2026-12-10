// The sole Core evidence boundary, bound to the evidence type exported by Route B Core.
// Core, not Studio, captures and validates first/final response headers before the first body byte.
// Never inspect headers, bodies, provider ids or HTTP status. Only the planned workflow failure metadata
// containers below are opened; arbitrary metadata is not evidence. No other consumer opens Core evidence.
import type { OneKeyGatewayEvidence } from "@omega/core";
import type { StudioGatewayEvidence } from "@omega/studio-protocol";

export interface StudioGatewayObservation {
  readonly phase: "absent" | "final";
  readonly evidence: StudioGatewayEvidence;
  /** Opaque in-memory replay token only. Never serialized, and never an HTTP request identity. */
  readonly token?: object;
}
const unknown = (): StudioGatewayEvidence => Object.freeze({ dispatched: "unknown", gatewayRequestId: null, clientRequestId: null });
const ulid = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const client = /^[\x21-\x7e]{1,128}$/;
const object = (value: unknown): value is object => typeof value === "object" && value !== null;

/** A data descriptor is mandatory: never invoke a getter, even one that returns plausible evidence. */
function field(value: unknown, name: string): { readonly present: boolean; readonly value?: unknown } {
  if (!object(value)) return { present: false };
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor === undefined) return { present: false };
    return { present: true, value: Object.hasOwn(descriptor, "value") ? descriptor.value : undefined };
  } catch { return { present: true }; }
}
function normalized(value: unknown): StudioGatewayEvidence {
  if (!object(value) || Array.isArray(value)) return unknown();
  // Bind field names to Core, but validate every unknown carrier rather than trusting a cast.
  const dispatched: unknown = field(value, "dispatched" satisfies keyof OneKeyGatewayEvidence).value;
  const requestId: unknown = field(value, "requestId" satisfies keyof OneKeyGatewayEvidence).value;
  const clientRequestId: unknown = field(value, "clientRequestId" satisfies keyof OneKeyGatewayEvidence).value;
  return Object.freeze({
    dispatched: dispatched === true || dispatched === false ? dispatched : "unknown",
    gatewayRequestId: typeof requestId === "string" && ulid.test(requestId) ? requestId : null,
    clientRequestId: typeof clientRequestId === "string" && client.test(clientRequestId) ? clientRequestId : null
  });
}

/** One explicit snapshot; malformed/accessor snapshots are final unknown, not a reason to fall through. */
function snapshotOf(carrier: unknown): StudioGatewayObservation | undefined {
  const snapshot = field(carrier, "gatewayEvidence");
  if (!snapshot.present) return undefined;
  return { phase: "final", evidence: normalized(snapshot.value), ...(object(carrier) ? { token: carrier } : {}) };
}

/** Accept model carriers, bounded error causes, or r6f workflow failure/retry metadata (including its failed result). */
export function readStudioGatewayEvidence(subject: unknown): StudioGatewayObservation {
  try {
    let current = subject;
    const kind = field(current, "kind").value;
    if (kind === "workflow.step.retrying" || kind === "workflow.step.failed") {
      // These envelopes have an explicit supported metadata carrier, not an error cause chain or top-level snapshot.
      const direct = snapshotOf(field(current, "metadata").value);
      if (direct !== undefined) return direct;
      if (kind === "workflow.step.failed") {
        const step = field(current, "step").value;
        if (field(step, "status").value === "failed") {
          const result = snapshotOf(field(step, "metadata").value);
          if (result !== undefined) return result;
        }
      }
      return { phase: "absent", evidence: unknown() };
    }
    // A failed-stream envelope is not an error-chain level. Only this adapter opens its error field.
    if (!field(current, "gatewayEvidence").present && field(current, "kind").value === "model.stream.failed") {
      current = field(current, "error").value;
    }
    const seen = new Set<object>();
    for (let level = 0; level < 3 && object(current) && !seen.has(current); level++) {
      seen.add(current);
      const snapshot = field(current, "gatewayEvidence");
      if (snapshot.present) return {
        phase: "final", evidence: normalized(snapshot.value), token: current
      };
      current = field(current, "cause").value;
    }
  } catch { /* Revoked proxies and unreadable carriers never establish a value. */ }
  return { phase: "absent", evidence: unknown() };
}
