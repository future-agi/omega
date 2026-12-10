/**
 * proof-receipts.ts (internal — not an `@omega/memory` exports-map subpath; imported by the store
 * layer as `../proof-receipts.js`) — the `omega-evidence-proof/v0` receipt slice the consolidation
 * rollback path emits (`createMemoryConsolidationRollbackApplyProofReceipt`).
 *
 * EXTRACTION SEAM (phase B of the package extraction): these are verbatim copies of the
 * evidence-receipt half of `@omega/core`'s `proof-receipts.ts` — same protocol constant, same
 * normalisation, byte-identical output. The canonical module stays in core because the visual
 * (builder) half and the parsers/validators are general Omega vocabulary consumed by releases,
 * transports and the receipt store; only the factory the memory store emits is mirrored here.
 * This package must not depend on core, and structural typing makes the two declarations
 * interchangeable at every boundary. Edit both copies or neither.
 */

import type { JsonObject } from "./types.js";

export const OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL = "omega-evidence-proof/v0";

export type OmegaProofReceiptStatus = "passed" | "failed" | "warning" | "skipped";
export type OmegaProofReceiptCheckStatus = OmegaProofReceiptStatus;

export interface OmegaVisualProofReceiptCheck {
  readonly id: string;
  readonly status: OmegaProofReceiptCheckStatus;
  readonly viewport?: string;
  readonly assertions: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaEvidenceProofReceiptSubject {
  readonly kind: string;
  readonly id: string;
  readonly ref?: string;
  readonly metadata?: JsonObject;
}

export interface OmegaEvidenceProofReceiptInput {
  readonly protocol?: typeof OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL;
  readonly status?: OmegaProofReceiptStatus;
  readonly generatedAt?: string;
  readonly surface: string;
  readonly subject: OmegaEvidenceProofReceiptSubject;
  readonly checks: readonly OmegaVisualProofReceiptCheck[];
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
  readonly metrics?: JsonObject;
  readonly metadata?: JsonObject;
}

export interface OmegaEvidenceProofReceipt extends Required<Pick<OmegaEvidenceProofReceiptInput, "protocol" | "status" | "generatedAt" | "surface" | "subject" | "checks">> {
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
  readonly metrics?: JsonObject;
  readonly metadata?: JsonObject;
}

export function createOmegaEvidenceProofReceipt(input: OmegaEvidenceProofReceiptInput): OmegaEvidenceProofReceipt {
  const checks = input.checks.map((check, index) => normalizeProofReceiptCheck(check, `checks[${index}]`));
  if (checks.length === 0) {
    throw new Error("Omega evidence proof receipt requires at least one check.");
  }
  const status = ownField(input, "status") ?? aggregateProofReceiptStatus(checks.map((check) => check.status)); // never an inherited status
  return withEvidenceIntegrity(cleanObject({
    protocol: input.protocol ?? OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL,
    status,
    generatedAt: optionalText(input.generatedAt) ?? new Date().toISOString(),
    surface: requiredText(input.surface, "surface"),
    subject: normalizeEvidenceProofSubject(input.subject),
    checks,
    evidenceRefs: normalizeStringListRecord(input.evidenceRefs),
    metrics: input.metrics,
    metadata: input.metadata
  })) as unknown as OmegaEvidenceProofReceipt;
}

function normalizeProofReceiptCheck(check: OmegaVisualProofReceiptCheck, path: string): OmegaVisualProofReceiptCheck {
  const assertions = uniqueStrings(check.assertions.map((assertion) => assertion.trim()).filter(Boolean));
  if (assertions.length === 0) {
    throw new Error(`Omega proof receipt requires ${path}.assertions.`);
  }
  if (!isProofReceiptStatus(check.status)) {
    throw new Error(`Omega proof receipt ${path}.status must be passed, failed, warning, or skipped.`);
  }
  return cleanObject({
    id: requiredText(check.id, `${path}.id`),
    status: check.status,
    viewport: optionalText(check.viewport),
    assertions,
    summary: optionalText(check.summary),
    metadata: check.metadata
  }) as unknown as OmegaVisualProofReceiptCheck;
}

function normalizeEvidenceProofSubject(subject: OmegaEvidenceProofReceiptSubject): OmegaEvidenceProofReceiptSubject {
  return cleanObject({
    kind: requiredText(subject.kind, "subject.kind"),
    id: requiredText(subject.id, "subject.id"),
    ref: optionalText(subject.ref),
    metadata: subject.metadata
  }) as unknown as OmegaEvidenceProofReceiptSubject;
}

function normalizeStringListRecord(value: Readonly<Record<string, readonly string[]>> | undefined): Readonly<Record<string, readonly string[]>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const output: Record<string, string[]> = {};
  for (const [rawKey, rawItems] of Object.entries(value)) {
    const key = rawKey.trim();
    const items = uniqueStrings(rawItems.map((item) => item.trim()).filter(Boolean));
    if (key.length > 0 && items.length > 0) {
      output[key] = items;
    }
  }
  return cleanObject(output) as Readonly<Record<string, readonly string[]>>;
}

function aggregateProofReceiptStatus(statuses: readonly OmegaProofReceiptStatus[]): OmegaProofReceiptStatus {
  if (statuses.some((status) => status === "failed")) {
    return "failed";
  }
  if (statuses.some((status) => status === "warning")) {
    return "warning";
  }
  if (statuses.every((status) => status === "skipped")) {
    return "skipped";
  }
  return "passed";
}

function requiredText(value: string | undefined, field: string): string {
  const text = value?.trim() ?? "";
  if (text.length === 0) {
    throw new Error(`Omega proof receipt requires ${field}.`);
  }
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function isProofReceiptStatus(value: unknown): value is OmegaProofReceiptStatus {
  return value === "passed" || value === "failed" || value === "warning" || value === "skipped";
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./internal/own-fields.js";

// Known issue #80, mirrored from `@omega/core`'s `evidence-integrity.ts` (this package must not depend on core): the
// receipt records the sha256 of its canonical JSON, without this field, so `omega proof validate` can tell a receipt
// edited after it was written. Same JSON round trip and key order as core, so the digests are byte-identical.
export interface OmegaEvidenceProofReceipt {
  readonly integrity?: { readonly algorithm: "sha256"; readonly digest: string };
}

function withEvidenceIntegrity<T extends Record<string, unknown>>(value: T): T {
  const content = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete content.integrity;
  return { ...value, integrity: { algorithm: "sha256", digest: createHash("sha256").update(canonicalEvidenceJson(content)).digest("hex") } };
}

// The value is a JSON round trip, so it holds only plain data. Own data properties only, read by descriptor, as
// mgmt/consolidation-chaining.ts does, so a polluted Object.prototype adds nothing to what is hashed. Objects and
// arrays are walked here; JSON.stringify only ever sees a primitive, which never consults a toJSON.
function canonicalEvidenceJson(value: unknown): string {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) return `[${value.map(canonicalEvidenceJson).join(",")}]`;
    const parts: string[] = [];
    for (const key of Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalEvidenceJson(descriptor.value)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// At the end so that no line above it moves.
import { createHash } from "node:crypto";
