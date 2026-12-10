/**
 * Live proof suites: gather the results of live checks (model provider smoke tests, adapter and
 * provider conformance, deployment health) into one suite with an overall status and an evidence proof
 * receipt. A check can carry its own receipt, a status, a skip reason or an error.
 */

import {
  createOmegaEvidenceProofReceipt,
  summarizeOmegaProofReceiptStatus,
  type OmegaEvidenceProofReceipt,
  type OmegaProofReceiptStatus,
  type OmegaVisualProofReceiptCheck
} from "./proof-receipts.js";
import type { JsonObject, JsonValue } from "./types.js";

/** Protocol id stamped on every live proof suite. */
export const OMEGA_LIVE_PROOF_SUITE_PROTOCOL = "omega-live-proof-suite/v0";

/**
 * What a live check tests: a model provider smoke test, runtime adapter or provider conformance,
 * deployment health, or a custom check.
 */
export type OmegaLiveProofSuiteCheckKind =
  | "model_provider_smoke"
  | "runtime_adapter_conformance"
  | "workflow_runtime_provider_conformance"
  | "realtime_provider_conformance"
  | "deployment_health"
  | "custom";

/** One check for `createOmegaLiveProofSuite`. */
export interface OmegaLiveProofSuiteCheckInput {
  /** Check id. Required. */
  readonly id: string;
  /** What the check tests. */
  readonly kind: OmegaLiveProofSuiteCheckKind;
  /** Display label. Defaults to the id. */
  readonly label?: string;
  /**
   * Whether a skipped check lowers the suite to `warning`.
   *
   * @default true
   */
  readonly required?: boolean;
  /** Names of the credentials the check needed, never their values. */
  readonly credentialRefs?: readonly string[];
  /** The check's own evidence receipt. */
  readonly receipt?: OmegaEvidenceProofReceipt;
  /**
   * The check's status. Defaults to the receipt's status; without a receipt, `skipped` when
   * `skipReason` is set, `failed` when `error` is set, and `skipped` otherwise.
   */
  readonly status?: OmegaProofReceiptStatus;
  /** Why the check did not run, such as a missing credential. */
  readonly skipReason?: string;
  /** The error, when the check failed to run. */
  readonly error?: string;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** A check as recorded in the suite, with its resolved label, status and summary. */
export interface OmegaLiveProofSuiteCheck {
  readonly id: string;
  readonly kind: OmegaLiveProofSuiteCheckKind;
  readonly label: string;
  readonly required: boolean;
  readonly status: OmegaProofReceiptStatus;
  readonly credentialRefs: readonly string[];
  readonly receipt?: OmegaEvidenceProofReceipt;
  readonly skipReason?: string;
  readonly error?: string;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

/** Input to `createOmegaLiveProofSuite`. */
export interface OmegaLiveProofSuiteInput {
  /**
   * Suite id.
   *
   * @default "omega-live-proof-suite"
   */
  readonly id?: string;
  /** ISO-8601 time. Defaults to now. */
  readonly generatedAt?: string;
  /** The checks. At least one is required. */
  readonly checks: readonly OmegaLiveProofSuiteCheckInput[];
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** A live proof suite: the checks, the overall status and the evidence receipt that summarizes them. */
export interface OmegaLiveProofSuite {
  readonly protocol: typeof OMEGA_LIVE_PROOF_SUITE_PROTOCOL;
  readonly id: string;
  readonly generatedAt: string;
  readonly status: OmegaProofReceiptStatus;
  readonly checks: readonly OmegaLiveProofSuiteCheck[];
  readonly receipt: OmegaEvidenceProofReceipt;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/**
 * Builds a live proof suite. The status is `failed` when any check failed, `warning` when any warned or
 * a required check was skipped, `skipped` when every check was skipped, and `passed` otherwise.
 *
 * @param input - The checks, and optional id and time.
 * @returns The suite, with an evidence receipt (surface `live-proof-suite`).
 * @throws Error - When there are no checks or a check has no id.
 */
export function createOmegaLiveProofSuite(input: OmegaLiveProofSuiteInput): OmegaLiveProofSuite {
  const checks = input.checks.map(normalizeLiveProofSuiteCheck);
  if (checks.length === 0) {
    throw new Error("Omega live proof suite requires at least one check.");
  }
  const id = textOr(input.id, "omega-live-proof-suite");
  const generatedAt = textOr(input.generatedAt, new Date().toISOString());
  const status = liveProofSuiteStatus(checks);
  const evidenceRefs = liveProofSuiteEvidenceRefs(checks);
  const receipt = createOmegaEvidenceProofReceipt({
    status,
    generatedAt,
    surface: "live-proof-suite",
    subject: {
      kind: "live_proof_suite",
      id,
      metadata: {
        protocol: OMEGA_LIVE_PROOF_SUITE_PROTOCOL
      }
    },
    checks: checks.map(liveProofSuiteReceiptCheck),
    ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
    metrics: liveProofSuiteMetrics(checks),
    metadata: cleanJsonObject({
      protocol: OMEGA_LIVE_PROOF_SUITE_PROTOCOL,
      suiteId: id,
      credentialRefs: uniqueStrings(checks.flatMap((check) => check.credentialRefs)),
      checks: checks.map((check) => liveProofSuiteCheckSummary(check)),
      ...input.metadata
    })
  });
  return cleanObject({
    protocol: OMEGA_LIVE_PROOF_SUITE_PROTOCOL,
    id,
    generatedAt,
    status,
    checks,
    receipt,
    summary: liveProofSuiteMetrics(checks),
    metadata: input.metadata
  }) as unknown as OmegaLiveProofSuite;
}

export function summarizeOmegaLiveProofSuite(suite: OmegaLiveProofSuite): JsonObject {
  return cleanObject({
    protocol: suite.protocol,
    id: suite.id,
    generatedAt: suite.generatedAt,
    status: suite.status,
    ready: suite.status === "passed" || suite.status === "warning",
    ...liveProofSuiteMetrics(suite.checks)
  });
}

export function omegaLiveProofSuiteToJson(suite: OmegaLiveProofSuite): JsonObject {
  return cleanObject({
    protocol: suite.protocol,
    id: suite.id,
    generatedAt: suite.generatedAt,
    status: suite.status,
    checks: suite.checks.map((check) => cleanObject({
      id: check.id,
      kind: check.kind,
      label: check.label,
      required: check.required,
      status: check.status,
      credentialRefs: [...check.credentialRefs],
      receipt: check.receipt !== undefined ? toJsonValue(check.receipt) : undefined,
      skipReason: check.skipReason,
      error: check.error,
      summary: check.summary,
      metadata: check.metadata
    })),
    receipt: toJsonValue(suite.receipt),
    summary: suite.summary,
    metadata: suite.metadata
  }) as unknown as JsonObject;
}

function normalizeLiveProofSuiteCheck(input: OmegaLiveProofSuiteCheckInput): OmegaLiveProofSuiteCheck {
  const id = requiredText(input.id, "check.id");
  const label = textOr(input.label, id);
  const credentialRefs = uniqueStrings(input.credentialRefs?.map((value) => value.trim()).filter(Boolean) ?? []);
  const status = input.status ?? input.receipt?.status ?? (input.skipReason !== undefined ? "skipped" : input.error !== undefined ? "failed" : "skipped");
  const summary = liveProofSuiteCheckText({
    label,
    status,
    ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
    ...(input.skipReason !== undefined ? { skipReason: input.skipReason } : {}),
    ...(input.error !== undefined ? { error: input.error } : {})
  });
  return cleanObject({
    id,
    kind: input.kind,
    label,
    required: input.required !== false,
    status,
    credentialRefs,
    receipt: input.receipt,
    skipReason: optionalText(input.skipReason),
    error: optionalText(input.error),
    summary,
    metadata: input.metadata
  }) as unknown as OmegaLiveProofSuiteCheck;
}

function liveProofSuiteStatus(checks: readonly OmegaLiveProofSuiteCheck[]): OmegaProofReceiptStatus {
  if (checks.some((check) => check.status === "failed")) {
    return "failed";
  }
  if (checks.some((check) => check.status === "warning")) {
    return "warning";
  }
  if (checks.some((check) => check.required && check.status === "skipped")) {
    return "warning";
  }
  if (checks.every((check) => check.status === "skipped")) {
    return "skipped";
  }
  return "passed";
}

function liveProofSuiteReceiptCheck(check: OmegaLiveProofSuiteCheck): OmegaVisualProofReceiptCheck {
  const receiptSummary = check.receipt !== undefined ? summarizeOmegaProofReceiptStatus(check.receipt) : undefined;
  return cleanObject({
    id: `live_proof_${slugId(check.id)}`,
    status: check.status,
    assertions: [
      check.summary,
      ...(check.required ? ["This live proof check is required for release-grade external readiness."] : ["This live proof check is optional."])
    ],
    metadata: cleanJsonObject({
      checkId: check.id,
      kind: check.kind,
      required: check.required,
      credentialRefs: [...check.credentialRefs],
      receiptProtocol: check.receipt?.protocol,
      receiptStatus: check.receipt?.status,
      receiptSurface: check.receipt?.surface,
      receiptSubjectKind: check.receipt?.subject.kind,
      receiptSubjectId: check.receipt?.subject.id,
      receiptSummary: receiptSummary?.summary,
      skipReason: check.skipReason,
      error: check.error,
      metadata: check.metadata
    })
  }) as unknown as OmegaVisualProofReceiptCheck;
}

function liveProofSuiteCheckText(input: {
  readonly label: string;
  readonly status: OmegaProofReceiptStatus;
  readonly receipt?: OmegaEvidenceProofReceipt;
  readonly skipReason?: string;
  readonly error?: string;
}): string {
  if (input.receipt !== undefined) {
    return `${input.label} produced ${input.receipt.surface} proof with status ${input.receipt.status}.`;
  }
  if (input.status === "skipped") {
    return `${input.label} skipped: ${input.skipReason ?? "no live credential or configuration was available"}.`;
  }
  if (input.status === "failed") {
    return `${input.label} failed: ${input.error ?? "live proof did not complete"}.`;
  }
  return `${input.label} completed with status ${input.status}.`;
}

function liveProofSuiteMetrics(checks: readonly OmegaLiveProofSuiteCheck[]): JsonObject {
  return cleanJsonObject({
    checks: checks.length,
    requiredChecks: checks.filter((check) => check.required).length,
    passedChecks: checks.filter((check) => check.status === "passed").length,
    warningChecks: checks.filter((check) => check.status === "warning").length,
    failedChecks: checks.filter((check) => check.status === "failed").length,
    skippedChecks: checks.filter((check) => check.status === "skipped").length,
    skippedRequiredChecks: checks.filter((check) => check.required && check.status === "skipped").length,
    liveReceipts: checks.filter((check) => check.receipt !== undefined).length,
    credentialRefs: uniqueStrings(checks.flatMap((check) => check.credentialRefs))
  });
}

function liveProofSuiteEvidenceRefs(checks: readonly OmegaLiveProofSuiteCheck[]): Readonly<Record<string, readonly string[]>> | undefined {
  const refs = uniqueStrings(checks
    .map((check) => check.receipt?.subject.ref ?? check.receipt?.subject.id)
    .filter((value): value is string => value !== undefined && value.trim().length > 0));
  return refs.length > 0 ? { receipts: refs } : undefined;
}

function liveProofSuiteCheckSummary(check: OmegaLiveProofSuiteCheck): JsonObject {
  return cleanJsonObject({
    id: check.id,
    kind: check.kind,
    required: check.required,
    status: check.status,
    credentialRefs: [...check.credentialRefs],
    receiptSurface: check.receipt?.surface,
    receiptSubjectKind: check.receipt?.subject.kind,
    receiptSubjectId: check.receipt?.subject.id,
    skipReason: check.skipReason,
    error: check.error
  });
}

function requiredText(value: string | undefined, field: string): string {
  const text = value?.trim() ?? "";
  if (text.length === 0) {
    throw new Error(`Omega live proof suite requires ${field}.`);
  }
  return text;
}

function textOr(value: string | undefined, fallback: string): string {
  const text = value?.trim();
  return text && text.length > 0 ? text : fallback;
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && text.length > 0 ? text : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean))).sort();
}

function slugId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "check";
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function cleanJsonObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
