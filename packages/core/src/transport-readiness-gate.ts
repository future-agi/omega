import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-transport-readiness-gate/v0` is the FAIL-CLOSED production-readiness gate for a transport
 * (a realtime SIP/WebRTC duplex link, a message-bus binding, a discrete-invocation endpoint — any
 * `omega-transport-binding`). It turns four kinds of independently-produced evidence —
 *
 *   1. conformance  — the wire-contract / portable-conformance verdict (does the transport carry
 *                     every required primitive, capability, modality, encoding?). Produced by the
 *                     conformance module (e.g. `OmegaPortableConformanceMatrix` in transport-common,
 *                     or a future `transport-conformance` report). This gate CONSUMES its verdict
 *                     SHAPE — it does NOT recompute conformance.
 *   2. slo          — the service-level-objective verdict (latency / jitter / loss / availability
 *                     within budget?). Produced by the SLO module. This gate CONSUMES its verdict
 *                     SHAPE — it does NOT measure or recompute the SLO.
 *   3. security     — the security posture checklist (TLS/transport encryption + authentication
 *                     binding, at minimum). Without this, a transport is NOT production-ready.
 *   4. interop      — real-infra interoperability evidence (Asterisk/FreeSWITCH for SIP, a real
 *                     browser + SFU for WebRTC). The gate REQUIRES this evidence to exist and pass;
 *                     it does NOT fabricate it. Optional `soak` (sustained load at scale) is an
 *                     additional dimension a policy MAY require.
 *
 * — into a single auditable verdict: `ready: yes/no` + the specific `blockers` that stop readiness,
 * plus a per-dimension breakdown a human or a release pipeline can re-run and reproduce.
 *
 * FAIL-CLOSED is the whole point: a missing dimension is a BLOCKER, never a pass-by-default. An
 * empty/absent evidence bundle is NOT ready. `ready` is true ONLY when EVERY required dimension is
 * present AND passing. Pure + deterministic: a function of the evidence verdicts + policy, so the
 * decision is reproducible and carries a stable fingerprint.
 *
 * Composition, not reimplementation: this module depends on the VERDICT SHAPES of the conformance
 * and SLO modules (`{ status, reasons }`-style evidence), never on their internal scoring logic.
 * Hand it the verdicts those modules emit; this gate aggregates them fail-closed.
 *
 * Honest residual: interop and soak evidence are supplied by REAL-infra runs (a live SIP PBX, a
 * real browser/SFU, soak at production scale). This gate REQUIRES that evidence as input — it does
 * not, and cannot, manufacture it.
 */
export const OMEGA_TRANSPORT_READINESS_GATE_PROTOCOL = "omega-transport-readiness-gate/v0" as const;

/** The four primary dimensions plus the optional soak dimension. */
export type OmegaTransportReadinessDimension =
  | "conformance"
  | "slo"
  | "security"
  | "interop"
  | "soak";

/**
 * A dimension evidence verdict. This is the SHAPE the conformance and SLO modules produce
 * (`OmegaPortableConformanceMatrix` already exposes `status: "passed" | "failed"`); the gate accepts
 * any evidence that reports a status + reasons. `present: false` (or an absent entry entirely) is
 * the FAIL-CLOSED "no evidence supplied" signal.
 */
export interface OmegaTransportReadinessEvidence {
  /** Whether ANY evidence was supplied for this dimension at all. Absent/undefined => not present. */
  readonly present?: boolean;
  /** The producing module's verdict. Anything other than "passed" blocks (fail-closed). */
  readonly status?: "passed" | "failed" | "blocked" | "unknown";
  /** Human/audit-readable reasons from the producing module (failures, missing capabilities, breaches). */
  readonly reasons?: readonly string[];
  /** Optional reference to the underlying evidence artifact (matrix id, SLO verdict id, run dir, …). */
  readonly evidenceRef?: string;
  /** Optional fingerprint of the underlying evidence artifact, carried for auditability. */
  readonly fingerprint?: string;
  /** Optional extra fields the producing module wants carried onto the verdict (additive). */
  readonly metadata?: JsonObject;
}

/** The evidence bundle handed to the gate. Each dimension is OPTIONAL — absence is fail-closed. */
export interface OmegaTransportReadinessEvidenceBundle {
  readonly conformance?: OmegaTransportReadinessEvidence;
  readonly slo?: OmegaTransportReadinessEvidence;
  readonly security?: OmegaTransportReadinessEvidence;
  readonly interop?: OmegaTransportReadinessEvidence;
  readonly soak?: OmegaTransportReadinessEvidence;
}

/**
 * Policy: which dimensions are REQUIRED to declare readiness. Defaults to the four core dimensions
 * (conformance, slo, security, interop) required and soak optional — the production-ready bar. A
 * policy can only TIGHTEN by adding soak; it cannot drop a core dimension below required (a
 * `required: false` on a core dimension is honored but is an explicitly-weakened, lower bar).
 */
export interface OmegaTransportReadinessPolicy {
  readonly conformance?: { readonly required?: boolean };
  readonly slo?: { readonly required?: boolean };
  readonly security?: { readonly required?: boolean };
  readonly interop?: { readonly required?: boolean };
  readonly soak?: { readonly required?: boolean };
}

export type OmegaTransportReadinessDimensionState =
  | "passed"
  | "failed"
  | "missing"
  | "not_required";

export interface OmegaTransportReadinessDimensionVerdict {
  readonly dimension: OmegaTransportReadinessDimension;
  readonly required: boolean;
  readonly present: boolean;
  readonly state: OmegaTransportReadinessDimensionState;
  /** True only when the dimension is satisfied for readiness purposes (passed, or not required). */
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly evidenceRef?: string;
  readonly fingerprint?: string;
}

export interface OmegaTransportReadinessVerdict {
  readonly protocol: typeof OMEGA_TRANSPORT_READINESS_GATE_PROTOCOL;
  readonly gateId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly transportRef?: string;
  /** True ONLY when every REQUIRED dimension is present and passing. Fail-closed otherwise. */
  readonly ready: boolean;
  /** Specific, ordered, deduped blockers. Empty iff ready. */
  readonly blockers: readonly string[];
  readonly requiredDimensions: readonly OmegaTransportReadinessDimension[];
  readonly byDimension: Readonly<Record<OmegaTransportReadinessDimension, OmegaTransportReadinessDimensionVerdict>>;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface EvaluateTransportReadinessOptions {
  readonly policy?: OmegaTransportReadinessPolicy;
  readonly transportRef?: string;
  readonly at?: string;
  readonly gateId?: string;
  readonly metadata?: JsonObject;
}

const DIMENSION_ORDER: readonly OmegaTransportReadinessDimension[] = [
  "conformance",
  "slo",
  "security",
  "interop",
  "soak"
];

/** Core dimensions are required by default; soak is optional by default. */
const DEFAULT_REQUIRED: Readonly<Record<OmegaTransportReadinessDimension, boolean>> = {
  conformance: true,
  slo: true,
  security: true,
  interop: true,
  soak: false
};

/**
 * Evaluate a transport's production readiness FAIL-CLOSED from an evidence bundle + policy.
 *
 * A dimension is OK iff: it is not required (explicitly weakened), OR it is present with a "passed"
 * status. Missing required evidence => blocker. Present-but-failed/blocked/unknown required
 * evidence => blocker. `ready` is true iff there are zero blockers, i.e. EVERY required dimension
 * passed. An empty bundle blocks on every required dimension (never ready-by-default).
 */
export function evaluateTransportReadiness(
  evidence: OmegaTransportReadinessEvidenceBundle,
  options: EvaluateTransportReadinessOptions = {}
): OmegaTransportReadinessVerdict {
  const policy = options.policy ?? {};
  const bundle = evidence ?? {};

  const blockers: string[] = [];
  const requiredDimensions: OmegaTransportReadinessDimension[] = [];
  const byDimension = {} as Record<OmegaTransportReadinessDimension, OmegaTransportReadinessDimensionVerdict>;

  for (const dimension of DIMENSION_ORDER) {
    const required = resolveRequired(dimension, policy);
    const raw = bundle[dimension];
    const verdict = evaluateDimension(dimension, required, raw);
    byDimension[dimension] = verdict;
    if (required) {
      requiredDimensions.push(dimension);
    }
    if (!verdict.ok) {
      blockers.push(blockerLine(verdict));
    }
  }

  const dedupedBlockers = dedupeStrings(blockers);
  const ready = dedupedBlockers.length === 0;
  const summary = readinessSummary(ready, dedupedBlockers, requiredDimensions, options.transportRef);

  const shape = cleanObject({
    protocol: OMEGA_TRANSPORT_READINESS_GATE_PROTOCOL,
    transportRef: optionalText(options.transportRef),
    ready,
    blockers: dedupedBlockers,
    requiredDimensions,
    byDimension,
    summary,
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaTransportReadinessVerdict>({
    ...(shape as JsonObject),
    gateId: options.gateId ?? `transport-readiness-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at: options.at ?? nowIso()
  });
}

function evaluateDimension(
  dimension: OmegaTransportReadinessDimension,
  required: boolean,
  raw: OmegaTransportReadinessEvidence | undefined
): OmegaTransportReadinessDimensionVerdict {
  const present = isPresent(raw);
  const evidenceRef = optionalText(raw?.evidenceRef);
  const fingerprint = optionalText(raw?.fingerprint);
  const sourceReasons = dedupeStrings(raw?.reasons ?? []);

  if (!required) {
    // Explicitly weakened: still surface the observed state for transparency, but never blocks.
    const observed = present ? statusState(raw?.status) : "missing";
    return cleanObject<OmegaTransportReadinessDimensionVerdict>({
      dimension,
      required,
      present,
      state: present ? observed : "not_required",
      ok: true,
      reasons: present ? sourceReasons : [`${dimension} not required by policy`],
      evidenceRef,
      fingerprint
    });
  }

  // Required dimension. Fail-closed.
  if (!present) {
    return cleanObject<OmegaTransportReadinessDimensionVerdict>({
      dimension,
      required,
      present: false,
      state: "missing",
      ok: false,
      reasons: [missingReason(dimension)],
      evidenceRef,
      fingerprint
    });
  }

  const passed = raw?.status === "passed";
  if (passed) {
    return cleanObject<OmegaTransportReadinessDimensionVerdict>({
      dimension,
      required,
      present: true,
      state: "passed",
      ok: true,
      reasons: sourceReasons,
      evidenceRef,
      fingerprint
    });
  }

  const failureReasons = sourceReasons.length > 0
    ? sourceReasons
    : [`${dimension} evidence reported status "${raw?.status ?? "unknown"}"`];
  return cleanObject<OmegaTransportReadinessDimensionVerdict>({
    dimension,
    required,
    present: true,
    state: "failed",
    ok: false,
    reasons: failureReasons,
    evidenceRef,
    fingerprint
  });
}

/** A dimension is "present" only if explicitly flagged present OR it carries a usable status. */
function isPresent(raw: OmegaTransportReadinessEvidence | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  if (raw.present === false) {
    return false;
  }
  if (raw.present === true) {
    return true;
  }
  // No explicit present flag: presence is implied by a concrete status verdict.
  return raw.status !== undefined;
}

function statusState(status: OmegaTransportReadinessEvidence["status"]): OmegaTransportReadinessDimensionState {
  return status === "passed" ? "passed" : "failed";
}

function resolveRequired(
  dimension: OmegaTransportReadinessDimension,
  policy: OmegaTransportReadinessPolicy
): boolean {
  const entry = policy[dimension];
  if (entry !== undefined && entry.required !== undefined) {
    return entry.required;
  }
  return DEFAULT_REQUIRED[dimension];
}

function missingReason(dimension: OmegaTransportReadinessDimension): string {
  switch (dimension) {
    case "conformance":
      return "conformance: no conformance evidence supplied (wire-contract conformance is required)";
    case "slo":
      return "slo: no SLO verdict supplied (latency/availability budget must be proven)";
    case "security":
      return "security: no security posture supplied (TLS/transport encryption + auth binding required)";
    case "interop":
      return "interop: no interoperability evidence supplied (real-infra interop run required: e.g. Asterisk/FreeSWITCH for SIP, browser+SFU for WebRTC)";
    case "soak":
      return "soak: no soak evidence supplied (sustained-load run at scale required by policy)";
    default:
      return `${dimension}: no evidence supplied`;
  }
}

function blockerLine(verdict: OmegaTransportReadinessDimensionVerdict): string {
  if (verdict.state === "missing") {
    // Missing reasons already carry the dimension prefix.
    return verdict.reasons[0] ?? `${verdict.dimension}: missing required evidence`;
  }
  const detail = verdict.reasons.length > 0 ? `: ${verdict.reasons.join("; ")}` : "";
  return `${verdict.dimension}: failed${detail}`;
}

function readinessSummary(
  ready: boolean,
  blockers: readonly string[],
  requiredDimensions: readonly OmegaTransportReadinessDimension[],
  transportRef: string | undefined
): string {
  const subject = optionalText(transportRef) ?? "transport";
  const required = requiredDimensions.length > 0 ? requiredDimensions.join(", ") : "none";
  if (ready) {
    return `${subject} is production-ready: all required dimensions passed (${required}).`;
  }
  return `${subject} is NOT production-ready: ${blockers.length} blocker${blockers.length === 1 ? "" : "s"} (required: ${required}).`;
}

export function omegaTransportReadinessVerdictToJson(verdict: OmegaTransportReadinessVerdict): JsonObject {
  return cleanObject(verdict);
}

export function summarizeOmegaTransportReadinessVerdict(verdict: OmegaTransportReadinessVerdict): JsonObject {
  return cleanObject({
    protocol: verdict.protocol,
    gateId: verdict.gateId,
    ready: verdict.ready,
    blockers: verdict.blockers.length,
    requiredDimensions: [...verdict.requiredDimensions],
    failedDimensions: DIMENSION_ORDER.filter((dimension) => !verdict.byDimension[dimension].ok)
  });
}

export function isOmegaTransportReadinessVerdict(value: unknown): value is OmegaTransportReadinessVerdict {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_TRANSPORT_READINESS_GATE_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.gateId === "string" &&
    typeof value.ready === "boolean" &&
    Array.isArray(value.blockers) &&
    Array.isArray(value.requiredDimensions) &&
    isJsonObject(value.byDimension)
  );
}

export function parseOmegaTransportReadinessVerdict(value: unknown): OmegaTransportReadinessVerdict {
  if (!isOmegaTransportReadinessVerdict(value)) {
    throw new Error("Value is not a valid omega-transport-readiness-gate/v0 artifact.");
  }
  return value;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
