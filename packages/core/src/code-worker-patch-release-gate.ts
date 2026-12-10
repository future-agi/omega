import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { OmegaWorkerPatchCapture } from "./worker-patch-capture.js";

export const OMEGA_CODE_WORKER_PATCH_RELEASE_GATE_PROTOCOL =
  "omega-code-worker-patch-release-gate/v0" as const;

export type OmegaCodeWorkerPatchReleaseGateStage =
  | "captured"
  | "review_pending"
  | "reviewed"
  | "merge_pending"
  | "merged"
  | "consolidated"
  | "rejected";

export type OmegaCodeWorkerPatchReleaseGateRequiredStage = "reviewed" | "merged" | "consolidated";

export type OmegaCodeWorkerPatchReleaseGateTransitionKind =
  | "enqueue_review"
  | "record_review"
  | "enqueue_merge"
  | "record_merge"
  | "record_consolidation"
  | "reject";

export interface OmegaCodeWorkerPatchReleaseGatePolicy {
  readonly reviewRequired: boolean;
  readonly mergeRequired: boolean;
  readonly restCycleRequired: boolean;
}

export interface OmegaCodeWorkerPatchReleaseGateTransition {
  readonly at: string;
  readonly kind: OmegaCodeWorkerPatchReleaseGateTransitionKind;
  readonly from: OmegaCodeWorkerPatchReleaseGateStage;
  readonly to: OmegaCodeWorkerPatchReleaseGateStage;
  readonly actorRef?: string;
  readonly receiptRef?: string;
  readonly note?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaCodeWorkerPatchReleaseGate {
  readonly protocol: typeof OMEGA_CODE_WORKER_PATCH_RELEASE_GATE_PROTOCOL;
  readonly gateId: string;
  readonly fingerprint: string;
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly patchRef: string;
  readonly stage: OmegaCodeWorkerPatchReleaseGateStage;
  readonly status: OmegaCodeWorkerPatchReleaseGateStage;
  readonly requiredStages: readonly OmegaCodeWorkerPatchReleaseGateRequiredStage[];
  readonly history: readonly OmegaCodeWorkerPatchReleaseGateTransition[];
  readonly blockedReason?: string;
  readonly sessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OpenCodeWorkerPatchReleaseGateInput {
  readonly gateId?: string;
  readonly openedAt?: string;
  readonly patch?: OmegaWorkerPatchCapture;
  readonly patchRef?: string;
  readonly policy: OmegaCodeWorkerPatchReleaseGatePolicy;
  readonly sessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface CodeWorkerPatchReleaseGateTransitionInput {
  readonly kind: OmegaCodeWorkerPatchReleaseGateTransitionKind;
  readonly at?: string;
  readonly actorRef?: string;
  readonly receiptRef?: string;
  readonly note?: string;
  readonly approved?: boolean;
  readonly blockedReason?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export class OmegaCodeWorkerPatchReleaseGateTransitionError extends Error {
  readonly code = "omega_code_worker_patch_release_gate_illegal_transition";
  readonly from: OmegaCodeWorkerPatchReleaseGateStage;
  readonly kind: OmegaCodeWorkerPatchReleaseGateTransitionKind;

  constructor(
    message: string,
    from: OmegaCodeWorkerPatchReleaseGateStage,
    kind: OmegaCodeWorkerPatchReleaseGateTransitionKind
  ) {
    super(message);
    this.name = "OmegaCodeWorkerPatchReleaseGateTransitionError";
    this.from = from;
    this.kind = kind;
  }
}

const TERMINAL_STAGES: ReadonlySet<OmegaCodeWorkerPatchReleaseGateStage> = new Set([
  "consolidated",
  "rejected"
]);

const TRANSITIONS: ReadonlyArray<{
  readonly kind: OmegaCodeWorkerPatchReleaseGateTransitionKind;
  readonly from: readonly OmegaCodeWorkerPatchReleaseGateStage[];
  readonly to: OmegaCodeWorkerPatchReleaseGateStage;
}> = [
  { kind: "enqueue_review", from: ["captured"], to: "review_pending" },
  { kind: "record_review", from: ["captured", "review_pending"], to: "reviewed" },
  { kind: "enqueue_merge", from: ["captured", "reviewed"], to: "merge_pending" },
  { kind: "record_merge", from: ["captured", "reviewed", "merge_pending"], to: "merged" },
  { kind: "record_consolidation", from: ["captured", "reviewed", "merged"], to: "consolidated" }
];

export function openCodeWorkerPatchReleaseGate(
  input: OpenCodeWorkerPatchReleaseGateInput
): OmegaCodeWorkerPatchReleaseGate {
  const patchRef = resolvePatchRef(input.patch, input.patchRef);
  const openedAt = input.openedAt ?? nowIso();
  const requiredStages = deriveRequiredStages(input.policy);
  const summary = optionalText(input.summary) ?? defaultSummary("captured", patchRef, requiredStages, undefined);
  const shape = cleanObject({
    protocol: OMEGA_CODE_WORKER_PATCH_RELEASE_GATE_PROTOCOL,
    openedAt,
    updatedAt: openedAt,
    patchRef,
    stage: "captured" as OmegaCodeWorkerPatchReleaseGateStage,
    status: "captured" as OmegaCodeWorkerPatchReleaseGateStage,
    requiredStages,
    history: [] as OmegaCodeWorkerPatchReleaseGateTransition[],
    sessionId: optionalText(input.sessionId) ?? optionalText(input.patch?.sessionId),
    planId: optionalText(input.planId) ?? optionalText(input.patch?.planId),
    workItemId: optionalText(input.workItemId) ?? optionalText(input.patch?.workItemId),
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    summary,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    ...shape,
    gateId: input.gateId ?? `code-worker-patch-release-gate-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as OmegaCodeWorkerPatchReleaseGate;
}

export function advanceCodeWorkerPatchReleaseGate(
  gate: OmegaCodeWorkerPatchReleaseGate,
  transition: CodeWorkerPatchReleaseGateTransitionInput
): OmegaCodeWorkerPatchReleaseGate {
  const at = transition.at ?? nowIso();
  const from = gate.stage;
  if (TERMINAL_STAGES.has(from)) {
    throw new OmegaCodeWorkerPatchReleaseGateTransitionError(
      `Code-worker patch release gate ${gate.gateId} is in terminal stage "${from}".`,
      from,
      transition.kind
    );
  }

  const to = resolveTargetStage(gate, transition, from);
  const history = appendTransition(gate, {
    at,
    kind: transition.kind,
    from,
    to,
    actorRef: optionalText(transition.actorRef),
    receiptRef: optionalText(transition.receiptRef),
    note: optionalText(transition.note),
    metadata: transition.metadata
  });
  const blockedReason = to === "rejected"
    ? optionalText(transition.blockedReason) ?? optionalText(transition.note) ?? "Patch rejected during release pipeline."
    : undefined;
  const shape = cleanObject({
    protocol: OMEGA_CODE_WORKER_PATCH_RELEASE_GATE_PROTOCOL,
    openedAt: gate.openedAt,
    updatedAt: at,
    patchRef: gate.patchRef,
    stage: to,
    status: to,
    requiredStages: gate.requiredStages,
    history,
    blockedReason,
    sessionId: gate.sessionId,
    planId: gate.planId,
    workItemId: gate.workItemId,
    evidenceRefs: uniqueStrings([...gate.evidenceRefs, ...(transition.evidenceRefs ?? [])]),
    summary: defaultSummary(to, gate.patchRef, gate.requiredStages, blockedReason),
    metadata: gate.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    ...shape,
    gateId: gate.gateId,
    fingerprint
  }) as unknown as OmegaCodeWorkerPatchReleaseGate;
}

export function enqueueCodeWorkerPatchReview(
  gate: OmegaCodeWorkerPatchReleaseGate,
  input: Omit<CodeWorkerPatchReleaseGateTransitionInput, "kind" | "approved"> = {}
): OmegaCodeWorkerPatchReleaseGate {
  return advanceCodeWorkerPatchReleaseGate(gate, { ...input, kind: "enqueue_review" });
}

export function recordCodeWorkerPatchReviewOutcome(
  gate: OmegaCodeWorkerPatchReleaseGate,
  input: Omit<CodeWorkerPatchReleaseGateTransitionInput, "kind"> & { readonly approved: boolean }
): OmegaCodeWorkerPatchReleaseGate {
  return advanceCodeWorkerPatchReleaseGate(gate, { ...input, kind: "record_review" });
}

export function enqueueCodeWorkerPatchMerge(
  gate: OmegaCodeWorkerPatchReleaseGate,
  input: Omit<CodeWorkerPatchReleaseGateTransitionInput, "kind" | "approved"> = {}
): OmegaCodeWorkerPatchReleaseGate {
  return advanceCodeWorkerPatchReleaseGate(gate, { ...input, kind: "enqueue_merge" });
}

export function recordCodeWorkerPatchMerge(
  gate: OmegaCodeWorkerPatchReleaseGate,
  input: Omit<CodeWorkerPatchReleaseGateTransitionInput, "kind" | "approved"> = {}
): OmegaCodeWorkerPatchReleaseGate {
  return advanceCodeWorkerPatchReleaseGate(gate, { ...input, kind: "record_merge" });
}

export function recordCodeWorkerPatchConsolidation(
  gate: OmegaCodeWorkerPatchReleaseGate,
  input: Omit<CodeWorkerPatchReleaseGateTransitionInput, "kind" | "approved"> = {}
): OmegaCodeWorkerPatchReleaseGate {
  return advanceCodeWorkerPatchReleaseGate(gate, { ...input, kind: "record_consolidation" });
}

export function rejectCodeWorkerPatchReleaseGate(
  gate: OmegaCodeWorkerPatchReleaseGate,
  input: Omit<CodeWorkerPatchReleaseGateTransitionInput, "kind" | "approved"> = {}
): OmegaCodeWorkerPatchReleaseGate {
  return advanceCodeWorkerPatchReleaseGate(gate, { ...input, kind: "reject" });
}

export function omegaCodeWorkerPatchReleaseGateToJson(
  gate: OmegaCodeWorkerPatchReleaseGate
): JsonObject {
  return cleanObject(gate);
}

export function summarizeOmegaCodeWorkerPatchReleaseGate(
  gate: OmegaCodeWorkerPatchReleaseGate
): JsonObject {
  return cleanObject({
    protocol: gate.protocol,
    gateId: gate.gateId,
    patchRef: gate.patchRef,
    stage: gate.stage,
    status: gate.status,
    requiredStages: [...gate.requiredStages],
    transitions: gate.history.length,
    blocked: gate.blockedReason !== undefined,
    blockedReason: gate.blockedReason,
    consolidated: gate.stage === "consolidated",
    rejected: gate.stage === "rejected",
    evidenceRefs: gate.evidenceRefs.length
  });
}

export function isOmegaCodeWorkerPatchReleaseGate(
  value: unknown
): value is OmegaCodeWorkerPatchReleaseGate {
  return isJsonObject(value)
    && value.protocol === OMEGA_CODE_WORKER_PATCH_RELEASE_GATE_PROTOCOL
    && typeof value.gateId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.openedAt === "string"
    && typeof value.updatedAt === "string"
    && typeof value.patchRef === "string"
    && typeof value.stage === "string"
    && typeof value.status === "string"
    && Array.isArray(value.requiredStages)
    && Array.isArray(value.history)
    && Array.isArray(value.evidenceRefs);
}

export function parseOmegaCodeWorkerPatchReleaseGate(
  value: unknown
): OmegaCodeWorkerPatchReleaseGate {
  if (!isOmegaCodeWorkerPatchReleaseGate(value)) {
    throw new Error("Value is not an omega-code-worker-patch-release-gate/v0 artifact.");
  }
  return value;
}

function resolveTargetStage(
  gate: OmegaCodeWorkerPatchReleaseGate,
  transition: CodeWorkerPatchReleaseGateTransitionInput,
  from: OmegaCodeWorkerPatchReleaseGateStage
): OmegaCodeWorkerPatchReleaseGateStage {
  if (transition.kind === "reject") {
    return "rejected";
  }
  if (transition.kind === "record_review" && transition.approved === false) {
    return "rejected";
  }
  const rule = TRANSITIONS.find((entry) => entry.kind === transition.kind);
  if (rule === undefined || !rule.from.includes(from)) {
    throw new OmegaCodeWorkerPatchReleaseGateTransitionError(
      `Transition "${transition.kind}" is not legal from stage "${from}" on code-worker patch release gate ${gate.gateId}.`,
      from,
      transition.kind
    );
  }
  if (transition.kind === "record_consolidation") {
    const unmet = unmetRequiredStages(gate.requiredStages, gate.history);
    if (unmet.length > 0) {
      throw new OmegaCodeWorkerPatchReleaseGateTransitionError(
        `Cannot consolidate code-worker patch release gate ${gate.gateId}: required stage(s) not satisfied: ${unmet.join(", ")}.`,
        from,
        transition.kind
      );
    }
  }
  return rule.to;
}

function unmetRequiredStages(
  requiredStages: readonly OmegaCodeWorkerPatchReleaseGateRequiredStage[],
  history: readonly OmegaCodeWorkerPatchReleaseGateTransition[]
): OmegaCodeWorkerPatchReleaseGateRequiredStage[] {
  const reached = new Set(history.map((entry) => entry.to));
  const unmet: OmegaCodeWorkerPatchReleaseGateRequiredStage[] = [];
  if (requiredStages.includes("reviewed") && !reached.has("reviewed")) {
    unmet.push("reviewed");
  }
  if (requiredStages.includes("merged") && !reached.has("merged")) {
    unmet.push("merged");
  }
  return unmet;
}

function deriveRequiredStages(
  policy: OmegaCodeWorkerPatchReleaseGatePolicy
): OmegaCodeWorkerPatchReleaseGateRequiredStage[] {
  const stages: OmegaCodeWorkerPatchReleaseGateRequiredStage[] = [];
  if (policy.reviewRequired) stages.push("reviewed");
  if (policy.mergeRequired) stages.push("merged");
  if (policy.restCycleRequired) stages.push("consolidated");
  return stages;
}

function appendTransition(
  gate: OmegaCodeWorkerPatchReleaseGate,
  entry: {
    readonly at: string;
    readonly kind: OmegaCodeWorkerPatchReleaseGateTransitionKind;
    readonly from: OmegaCodeWorkerPatchReleaseGateStage;
    readonly to: OmegaCodeWorkerPatchReleaseGateStage;
    readonly actorRef?: string | undefined;
    readonly receiptRef?: string | undefined;
    readonly note?: string | undefined;
    readonly metadata?: JsonObject | undefined;
  }
): OmegaCodeWorkerPatchReleaseGateTransition[] {
  return [...gate.history, cleanObject(entry) as unknown as OmegaCodeWorkerPatchReleaseGateTransition];
}

function resolvePatchRef(patch: OmegaWorkerPatchCapture | undefined, patchRef: string | undefined): string {
  const explicit = optionalText(patchRef);
  if (explicit !== undefined) {
    return explicit;
  }
  if (patch !== undefined) {
    return `omega://worker-patch-captures/${patch.captureId}`;
  }
  throw new Error("openCodeWorkerPatchReleaseGate requires a patch capture or an explicit patchRef.");
}

function defaultSummary(
  stage: OmegaCodeWorkerPatchReleaseGateStage,
  patchRef: string,
  requiredStages: readonly OmegaCodeWorkerPatchReleaseGateRequiredStage[],
  blockedReason: string | undefined
): string {
  if (stage === "rejected") {
    return `Code-worker patch release gate for ${patchRef} rejected: ${blockedReason ?? "patch rejected."}`;
  }
  const required = requiredStages.length > 0 ? requiredStages.join(", ") : "none";
  return `Code-worker patch release gate for ${patchRef} at stage "${stage}" (required: ${required}).`;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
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
