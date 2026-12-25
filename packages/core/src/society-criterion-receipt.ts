/**
 * society-criterion-receipt.ts — omega-society-criterion-verification/v0
 *
 * The criterion-verification receipt VALUE TYPE, its canonical construction, and its verifier.
 *
 * This is the Article I ground-truth receipt for one society member attempt: a host verifier decided
 * whether the member's declared success criterion was established by real tool output, and this module
 * turns that decision into a deterministic, tamper-evident record whose `receiptId` is the SHA-256 of its
 * own canonical payload. Nothing here parses model prose: a receipt-shaped artifact has no authority
 * because artifacts are never read as receipts.
 *
 * ## Why it is a LEAF module and not part of `society-runtime.ts`
 *
 * It was carved out of `society-runtime.ts` (which imports `framework.ts`, which imports `runtime.ts`) so
 * that the RUNTIME can verify a receipt without closing an import cycle back through the society engine.
 * The answer-honesty guard (`society-answer-qualification.ts`) needs exactly one thing from the society
 * layer — "is this object a valid, verified receipt?" — and the correct way to give it that is a leaf with
 * no dependencies beyond `node:crypto`, NOT a second, laxer copy of the verifier. One verifier, one
 * canonical form: a second one is how an unverified receipt would walk through a guard that trusts it.
 *
 * `society-runtime.ts` re-exports every public name below, so its public API is unchanged by the move.
 */

import { createHash } from "node:crypto";
import { ownField } from "./own-fields.js";

/** Host-issued proof that one worker attempt was checked against its exact declared criterion. */
export const OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL =
  "omega-society-criterion-verification/v0" as const;

/** Canonical host evidence included in a criterion-verification decision. */
export interface SocietyCriterionToolEvidence {
  readonly toolResultId: string;
  readonly toolName: string;
  /** SHA-256 of the host-observed, canonical tool result. */
  readonly resultSha256: string;
}

/**
 * Deterministic, tamper-evident receipt issued by the runtime from a host decision. `receiptId` binds the
 * exact criterion, attempt identity, artifact digest, and canonical tool-result digests. Receipt-shaped model
 * prose has no authority because artifacts are never parsed as receipts.
 */
export interface SocietyCriterionVerificationReceipt {
  readonly protocol: typeof OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL;
  readonly receiptId: string;
  readonly status: "verified" | "unverified";
  readonly societyId: string;
  readonly subtaskId: string;
  readonly assignee: string;
  readonly attempt: number;
  readonly successCriterion: string;
  readonly criterionSha256: string;
  readonly artifactSha256: string;
  readonly evidenceSha256: string;
  readonly evidence: readonly SocietyCriterionToolEvidence[];
  readonly reason: string;
  /**
   * `false` on an `unverified` receipt whose criterion the host had no way to check: nothing failed, and
   * nothing is confirmed. Absent on every other receipt. `receiptId` covers it like every other field.
   */
  readonly checked?: false;
}

const SOCIETY_CRITERION_RECEIPT_REASON_MAX_CHARS = 600;
const SOCIETY_CRITERION_EVIDENCE_FIELD_MAX_CHARS = 512;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const SOCIETY_CRITERION_RECEIPT_KEYS = new Set([
  "protocol",
  "receiptId",
  "status",
  "societyId",
  "subtaskId",
  "assignee",
  "attempt",
  "successCriterion",
  "criterionSha256",
  "artifactSha256",
  "evidenceSha256",
  "evidence",
  "reason",
]);
/** The keys of a receipt that says its criterion was not checked. */
const SOCIETY_UNCHECKED_CRITERION_RECEIPT_KEYS = new Set([...SOCIETY_CRITERION_RECEIPT_KEYS, "checked"]);
const SOCIETY_CRITERION_EVIDENCE_KEYS = new Set([
  "toolResultId",
  "toolName",
  "resultSha256",
]);

/**
 * The most tool-evidence bindings one criterion receipt may carry. A host that exceeds it has its
 * ENTIRE list discarded — the receipt then reads "malformed tool-evidence bindings", which describes
 * the shape and not the cause. Exported so a host can bound its own list against the real number
 * instead of duplicating a literal that can drift.
 */
export const SOCIETY_CRITERION_EVIDENCE_MAX_BINDINGS = 64;

interface SocietyCriterionReceiptFields {
  readonly status: SocietyCriterionVerificationReceipt["status"];
  readonly societyId: string;
  readonly subtaskId: string;
  readonly assignee: string;
  readonly attempt: number;
  readonly successCriterion: string;
  readonly artifact: string;
  readonly evidence: readonly SocietyCriterionToolEvidence[];
  readonly reason: string;
  /** Only read with `status: "unverified"`. */
  readonly checked?: false;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hasExactCriterionKeys(value: object, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}

export function compareCanonicalText(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function boundedCriterionReceiptReason(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return "host verifier did not establish the declared success criterion";
  return compact.length <= SOCIETY_CRITERION_RECEIPT_REASON_MAX_CHARS
    ? compact
    : `${textStart(compact, SOCIETY_CRITERION_RECEIPT_REASON_MAX_CHARS - 3)}...`;
}

export function normalizeCriterionToolEvidence(
  values: readonly SocietyCriterionToolEvidence[]
): readonly SocietyCriterionToolEvidence[] | undefined {
  if (!Array.isArray(values) || values.length > SOCIETY_CRITERION_EVIDENCE_MAX_BINDINGS) return undefined;
  const normalized: SocietyCriterionToolEvidence[] = [];
  const keys = new Set<string>();
  for (const value of values) {
    if (
      typeof value !== "object" || value === null ||
      !hasExactCriterionKeys(value, SOCIETY_CRITERION_EVIDENCE_KEYS)
    ) return undefined;
    if (
      typeof value.toolResultId !== "string" ||
      typeof value.toolName !== "string" ||
      typeof value.resultSha256 !== "string"
    ) return undefined;
    const toolResultId = value.toolResultId.trim();
    const toolName = value.toolName.trim();
    const resultSha256 = value.resultSha256.trim().toLowerCase();
    if (
      toolResultId.length === 0 || toolResultId.length > SOCIETY_CRITERION_EVIDENCE_FIELD_MAX_CHARS ||
      toolName.length === 0 || toolName.length > SOCIETY_CRITERION_EVIDENCE_FIELD_MAX_CHARS ||
      !SHA256_HEX.test(resultSha256)
    ) return undefined;
    const key = `${toolResultId}\0${toolName}`;
    if (keys.has(key)) return undefined;
    keys.add(key);
    normalized.push({ toolResultId, toolName, resultSha256 });
  }
  return normalized.sort((left, right) =>
    compareCanonicalText(left.toolResultId, right.toolResultId)
      || compareCanonicalText(left.toolName, right.toolName)
      || compareCanonicalText(left.resultSha256, right.resultSha256)
  );
}

function criterionReceiptPayload(input: Omit<SocietyCriterionVerificationReceipt, "receiptId">): string {
  return JSON.stringify({
    protocol: input.protocol,
    status: input.status,
    societyId: input.societyId,
    subtaskId: input.subtaskId,
    assignee: input.assignee,
    attempt: input.attempt,
    successCriterion: input.successCriterion,
    criterionSha256: input.criterionSha256,
    artifactSha256: input.artifactSha256,
    evidenceSha256: input.evidenceSha256,
    evidence: input.evidence,
    reason: input.reason,
    ...(input.checked === false ? { checked: false } : {}),
  });
}

export function createSocietyCriterionReceipt(input: SocietyCriterionReceiptFields): SocietyCriterionVerificationReceipt {
  const evidence = normalizeCriterionToolEvidence(input.evidence) ?? [];
  const receiptWithoutId = {
    protocol: OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL,
    status: input.status,
    societyId: input.societyId,
    subtaskId: input.subtaskId,
    assignee: input.assignee,
    attempt: input.attempt,
    successCriterion: input.successCriterion,
    criterionSha256: sha256Hex(input.successCriterion),
    artifactSha256: sha256Hex(input.artifact),
    evidenceSha256: sha256Hex(JSON.stringify(evidence)),
    evidence,
    reason: boundedCriterionReceiptReason(input.reason),
    ...(input.status === "unverified" && input.checked === false ? { checked: false as const } : {}),
  } satisfies Omit<SocietyCriterionVerificationReceipt, "receiptId">;
  return {
    ...receiptWithoutId,
    receiptId: `sha256:${sha256Hex(criterionReceiptPayload(receiptWithoutId))}`,
  };
}

/** Validate a serialized criterion receipt without consulting model-authored artifact text. */
export function verifySocietyCriterionReceipt(value: unknown): value is SocietyCriterionVerificationReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const unchecked = Object.hasOwn(value, "checked");
  if (!hasExactCriterionKeys(value, unchecked ? SOCIETY_UNCHECKED_CRITERION_RECEIPT_KEYS : SOCIETY_CRITERION_RECEIPT_KEYS)) return false;
  const receipt = value as Partial<SocietyCriterionVerificationReceipt>;
  if (unchecked && (ownField(value, "checked") !== false || ownField(value, "status") !== "unverified")) return false;
  if (
    receipt.protocol !== OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL ||
    (receipt.status !== "verified" && receipt.status !== "unverified") ||
    typeof receipt.receiptId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(receipt.receiptId) ||
    typeof receipt.societyId !== "string" || receipt.societyId.length === 0 ||
    typeof receipt.subtaskId !== "string" || receipt.subtaskId.length === 0 ||
    typeof receipt.assignee !== "string" || receipt.assignee.length === 0 ||
    typeof receipt.attempt !== "number" || !Number.isSafeInteger(receipt.attempt) || receipt.attempt < 1 ||
    typeof receipt.successCriterion !== "string" || receipt.successCriterion.trim().length === 0 ||
    typeof receipt.criterionSha256 !== "string" || !SHA256_HEX.test(receipt.criterionSha256) ||
    typeof receipt.artifactSha256 !== "string" || !SHA256_HEX.test(receipt.artifactSha256) ||
    typeof receipt.evidenceSha256 !== "string" || !SHA256_HEX.test(receipt.evidenceSha256) ||
    typeof receipt.reason !== "string" || receipt.reason.length === 0 ||
    !Array.isArray(receipt.evidence)
  ) return false;
  const evidence = normalizeCriterionToolEvidence(receipt.evidence);
  if (evidence === undefined || (receipt.status === "verified" && evidence.length === 0)) return false;
  for (let index = 0; index < evidence.length; index += 1) {
    const raw = receipt.evidence[index];
    const canonical = evidence[index];
    if (
      raw === undefined || canonical === undefined ||
      raw.toolResultId !== canonical.toolResultId ||
      raw.toolName !== canonical.toolName ||
      raw.resultSha256 !== canonical.resultSha256
    ) return false;
  }
  if (receipt.reason !== boundedCriterionReceiptReason(receipt.reason)) return false;
  if (receipt.criterionSha256 !== sha256Hex(receipt.successCriterion)) return false;
  if (receipt.evidenceSha256 !== sha256Hex(JSON.stringify(evidence))) return false;
  const canonical = {
    protocol: receipt.protocol,
    status: receipt.status,
    societyId: receipt.societyId,
    subtaskId: receipt.subtaskId,
    assignee: receipt.assignee,
    attempt: receipt.attempt,
    successCriterion: receipt.successCriterion,
    criterionSha256: receipt.criterionSha256,
    artifactSha256: receipt.artifactSha256,
    evidenceSha256: receipt.evidenceSha256,
    evidence,
    reason: receipt.reason,
    ...(unchecked ? { checked: false as const } : {}),
  } satisfies Omit<SocietyCriterionVerificationReceipt, "receiptId">;
  return receipt.receiptId === `sha256:${sha256Hex(criterionReceiptPayload(canonical))}`;
}
import { textStart } from "./society-text-cut.js";
