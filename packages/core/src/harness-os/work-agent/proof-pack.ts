// Phase 12F — Flagship Work Agent — the public PROOF PACK: a portable, self-contained,
// third-party-verifiable bundle of a completed task's evidence.
//
// A proof pack is the exportable answer to "prove it": the final answer PLUS the receipts that back
// it (ground-truth receipts + promotion decision refs), the artifacts it produced (content embedded
// when small, referenced by content address when large), the research citation bindings and dataset
// reconciliation receipts when the task produced them, the spend, and a bundle-level INTEGRITY HASH
// over the canonicalized portable content. The daemon may append one format-constrained transport
// request id after sealing. {@link verifyProofPack} is the matching OFFLINE verifier: it
// recomputes the bundle hash, re-hashes every embedded artifact against its declared content address,
// and checks the citation/reconciliation records for internal consistency — with NO network and NO
// store, so a third party can verify a downloaded pack on their own machine.
//
// The pack is self-describing (a `protocol` tag + `embedMaxBytes` cutoff it recorded) and reuses the
// one house hashing discipline (`../memory/hash-chain.ts` canonical, key-order-independent sha256),
// so the same bytes always yield the same bundle hash regardless of key order.

import { createHash } from "node:crypto";

import { hashCanonical } from "../../harness-os-memory-event-log.js";
import type { CapturedSource, CitationBindingResult } from "./citation-binding.js";
import type { ReconciliationReceipt } from "./reconciliation.js";
import { WorkAgentError } from "./errors.js";

/** Protocol tag stamped on every {@link ProofPack} (versioned from day one). */
export const OMEGA_PROOF_PACK_PROTOCOL = "omega-proof-pack/v1" as const;

/**
 * Default embed cutoff: an artifact whose content is <= this many bytes is embedded (base64) so the
 * pack is self-contained; a larger artifact is REFERENCED by content address (its bytes are not
 * carried) to keep the bundle portable. The cutoff is recorded on the pack so a reader knows the rule
 * that was applied.
 */
export const PROOF_PACK_DEFAULT_EMBED_MAX_BYTES = 256 * 1024;

/** A 64-hex sha256 content address. */
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Per-exchange HTTP request ids added by the daemon after a proof pack is sealed. */
const TRANSPORT_REQUEST_ID = /^req_[0-9a-f]{32}$/;
const SEALED_TOP_LEVEL_KEYS = new Set([
  "protocol",
  "generatedAt",
  "task",
  "answer",
  "spend",
  "receipts",
  "artifacts",
  "citation",
  "reconciliation",
  "embedMaxBytes",
  "runEvidence"
]);

// ── Bundle shape ──────────────────────────────────────────────────────────────────

/** The task a pack proves (identity + optional human framing). */
export interface ProofPackTask {
  readonly id: string;
  readonly title?: string;
  readonly category?: string;
  readonly summary?: string;
}

/** The cumulative spend a task incurred. */
export interface ProofPackSpend {
  readonly costUsd: number;
  readonly tokens: number;
}

/** How one artifact's bytes are carried: embedded base64, or referenced by address only. */
export type ProofPackArtifactStorage =
  | { readonly embedded: true; readonly encoding: "base64"; readonly content: string }
  | { readonly embedded: false; readonly reason: "oversize" | "content_unavailable" };

/** One artifact in the pack: its name + content address + size + how its bytes are (or are not) carried. */
export interface ProofPackArtifact {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly kind?: string;
  readonly mediaType?: string;
  readonly storage: ProofPackArtifactStorage;
}

/**
 * One embedded receipt record. Kept OPAQUE (a JSON object) so a pack can carry receipts from any
 * source verbatim — a core `GroundTruthReceipt`, a product-projected verification receipt, etc. —
 * without coupling the portable pack to a producer's type. Its bytes are covered by the bundle seal.
 */
export type ProofPackReceiptRecord = Readonly<Record<string, unknown>>;

/** The receipts backing a task: ground-truth receipts embedded whole + promotion decision refs. */
export interface ProofPackReceipts {
  readonly groundTruth: readonly ProofPackReceiptRecord[];
  readonly promotionRefs: readonly string[];
}

/** The research citation evidence: the binding result + the captured sources it resolved against. */
export interface ProofPackCitation {
  readonly binding: CitationBindingResult;
  readonly sources: readonly CapturedSource[];
}

/** The bundle-level integrity seal over the canonicalized content (everything except this field). */
export interface ProofPackIntegrity {
  readonly algorithm: "sha256";
  readonly hash: string;
}

/** A portable, self-contained, third-party-verifiable proof pack (omega-proof-pack/v1). */
export interface ProofPack {
  readonly protocol: typeof OMEGA_PROOF_PACK_PROTOCOL;
  readonly generatedAt: string;
  readonly task: ProofPackTask;
  readonly answer: string;
  readonly spend?: ProofPackSpend;
  readonly receipts: ProofPackReceipts;
  readonly artifacts: readonly ProofPackArtifact[];
  readonly citation?: ProofPackCitation;
  readonly reconciliation?: readonly ReconciliationReceipt[];
  /** The embed cutoff (bytes) applied to artifacts; recorded so a reader knows the rule. */
  readonly embedMaxBytes: number;
  readonly integrity: ProofPackIntegrity;
}

// ── Build inputs ──────────────────────────────────────────────────────────────────

/**
 * One artifact input. Provide `content` (the raw bytes) and the pack computes its sha256/size and
 * embeds it when small; a large one is referenced. For an artifact whose bytes are not available at
 * build time, omit `content` and provide the known `sha256` + `bytes` — it is referenced honestly.
 */
export interface ProofPackArtifactInput {
  readonly name: string;
  readonly kind?: string;
  readonly mediaType?: string;
  readonly content?: Uint8Array;
  readonly sha256?: string;
  readonly bytes?: number;
}

/** Inputs to {@link buildProofPack}. The caller (e.g. the export route) assembles these from real records. */
export interface BuildProofPackInput {
  readonly task: ProofPackTask;
  readonly answer: string;
  readonly spend?: ProofPackSpend;
  readonly groundTruthReceipts?: readonly ProofPackReceiptRecord[];
  readonly promotionRefs?: readonly string[];
  readonly artifacts?: readonly ProofPackArtifactInput[];
  readonly citation?: ProofPackCitation;
  readonly reconciliation?: readonly ReconciliationReceipt[];
  /** Embed cutoff override (bytes). Defaults to {@link PROOF_PACK_DEFAULT_EMBED_MAX_BYTES}. */
  readonly embedMaxBytes?: number;
  /** Injectable ISO clock for deterministic packs. Defaults to `new Date().toISOString()`. */
  readonly now?: () => string;
}

/**
 * Assemble a portable proof pack. Computes each artifact's content address from its bytes (embedding
 * it when within the cutoff, referencing it otherwise), then seals the whole with a canonical sha256
 * so any later edit is detectable offline by {@link verifyProofPack}.
 *
 * @throws {WorkAgentError} `invalid_config` when the task id or answer is empty, or an artifact
 *   provides neither `content` nor a valid `sha256`+`bytes` pair.
 */
export function buildProofPack(input: BuildProofPackInput): ProofPack {
  if (input === null || typeof input !== "object") {
    throw new WorkAgentError("invalid_config", "buildProofPack requires an input object.");
  }
  const taskId = typeof input.task?.id === "string" ? input.task.id.trim() : "";
  if (taskId.length === 0) {
    throw new WorkAgentError("invalid_config", "proof pack requires a task.id.");
  }
  if (typeof input.answer !== "string") {
    throw new WorkAgentError("invalid_config", "proof pack requires an answer string.");
  }
  const embedMaxBytes = input.embedMaxBytes ?? PROOF_PACK_DEFAULT_EMBED_MAX_BYTES;
  if (!Number.isInteger(embedMaxBytes) || embedMaxBytes < 0) {
    throw new WorkAgentError("invalid_config", "embedMaxBytes must be a non-negative integer.");
  }
  const now = input.now ?? (() => new Date().toISOString());

  const artifacts = (input.artifacts ?? []).map((artifact) => buildArtifact(artifact, embedMaxBytes));

  const body = {
    protocol: OMEGA_PROOF_PACK_PROTOCOL,
    generatedAt: now(),
    task: cleanTask(input.task),
    answer: input.answer,
    ...(input.spend !== undefined ? { spend: input.spend } : {}),
    receipts: {
      groundTruth: [...(input.groundTruthReceipts ?? [])],
      promotionRefs: [...(input.promotionRefs ?? [])]
    },
    artifacts,
    ...(input.citation !== undefined ? { citation: input.citation } : {}),
    ...(input.reconciliation !== undefined ? { reconciliation: [...input.reconciliation] } : {}),
    embedMaxBytes
  } satisfies Omit<ProofPack, "integrity">;

  return { ...body, integrity: { algorithm: "sha256", hash: hashCanonical(body) } };
}

function cleanTask(task: ProofPackTask): ProofPackTask {
  return {
    id: task.id,
    ...(task.title !== undefined ? { title: task.title } : {}),
    ...(task.category !== undefined ? { category: task.category } : {}),
    ...(task.summary !== undefined ? { summary: task.summary } : {})
  };
}

function buildArtifact(input: ProofPackArtifactInput, embedMaxBytes: number): ProofPackArtifact {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length === 0) {
    throw new WorkAgentError("invalid_config", "proof pack artifact requires a name.");
  }
  const base = {
    name,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {})
  };
  if (input.content !== undefined) {
    const bytes = input.content.byteLength;
    const sha256 = sha256Bytes(input.content);
    if (bytes <= embedMaxBytes) {
      return { ...base, sha256, bytes, storage: { embedded: true, encoding: "base64", content: toBase64(input.content) } };
    }
    return { ...base, sha256, bytes, storage: { embedded: false, reason: "oversize" } };
  }
  // No bytes available: reference honestly, but only with a real content address + size.
  if (typeof input.sha256 !== "string" || !SHA256_HEX.test(input.sha256) || typeof input.bytes !== "number" || input.bytes < 0) {
    throw new WorkAgentError(
      "invalid_config",
      `proof pack artifact ${name} without content must provide a valid sha256 (64 hex) and bytes.`
    );
  }
  return { ...base, sha256: input.sha256, bytes: input.bytes, storage: { embedded: false, reason: "content_unavailable" } };
}

// ── Offline verification ────────────────────────────────────────────────────────────

/** A single verification failure. */
export type ProofPackViolationCode =
  | "integrity_mismatch" // the recomputed bundle hash differs from the sealed one (any field was edited)
  | "unknown_top_level_field" // an unrecognized top-level field is not a supported sealed proof extension
  | "invalid_transport_request_id" // a request_id is present but is not a daemon transport id
  | "artifact_content_missing" // an artifact marked embedded carries no content
  | "artifact_size_mismatch" // an embedded artifact's decoded length differs from its declared bytes
  | "artifact_malformed" // an artifact's content address or size is not well-formed (reference or embedded)
  | "artifact_hash_mismatch" // an embedded artifact's decoded bytes do not hash to its declared sha256
  | "citation_inconsistent" // a citation binding's ok/refusals disagree, or it resolves an unknown source
  | "reconciliation_inconsistent"; // a reconciliation receipt's ok disagrees with its refusals

/** One violation with a machine-readable code + a human detail + the ref it concerns. */
export interface ProofPackViolation {
  readonly code: ProofPackViolationCode;
  readonly detail: string;
  /** The artifact name / claim id / receipt index the violation concerns, when applicable. */
  readonly ref?: string;
}

/** The result of {@link verifyProofPack}: `ok` iff there are zero violations. */
export interface ProofPackVerification {
  readonly ok: boolean;
  readonly checkedArtifacts: number;
  readonly embeddedArtifacts: number;
  readonly violations: readonly ProofPackViolation[];
}

/**
 * Verify a proof pack OFFLINE (no network, no store). Recomputes the canonical bundle hash, re-hashes
 * every embedded artifact against its declared content address + size, and checks the citation /
 * reconciliation records for internal consistency. A tamper or a missing piece is a reported
 * violation (never thrown — a bad pack is a normal verification outcome); only STRUCTURAL misuse (the
 * argument is not a proof-pack-shaped object) throws {@link WorkAgentError}.
 *
 * @throws {WorkAgentError} `invalid_config` when `bundle` is not an object carrying the proof-pack
 *   protocol + an integrity seal.
 */
export function verifyProofPack(bundle: unknown): ProofPackVerification {
  if (!isRecord(bundle) || bundle.protocol !== OMEGA_PROOF_PACK_PROTOCOL || !isRecord(bundle.integrity)) {
    throw new WorkAgentError("invalid_config", "verifyProofPack requires an omega-proof-pack/v1 bundle with an integrity seal.");
  }
  const violations: ProofPackViolation[] = [];

  // 1. Top-level shape + bundle integrity. `runEvidence` is the established sealed server extension.
  // The daemon alone attaches a syntactically exact request id after sealing; every other field is
  // either sealed or rejected so an allowlist cannot silently become an arbitrary extension channel.
  const { integrity, request_id, ...unsignedBody } = bundle;
  for (const key of Object.keys(unsignedBody)) {
    if (!SEALED_TOP_LEVEL_KEYS.has(key)) {
      violations.push({ code: "unknown_top_level_field", detail: `unrecognized proof-pack field ${key}`, ref: key });
    }
  }
  if (request_id !== undefined && !isTransportRequestId(request_id)) {
    violations.push({ code: "invalid_transport_request_id", detail: "request_id is not a daemon transport id", ref: "request_id" });
  }
  const body = isTransportRequestId(request_id)
    ? unsignedBody
    : request_id === undefined
      ? unsignedBody
      : { ...unsignedBody, request_id };
  const recomputed = hashCanonical(body);
  const sealed = isRecord(integrity) && typeof integrity.hash === "string" ? integrity.hash : undefined;
  if (integrity.algorithm !== "sha256") {
    violations.push({ code: "integrity_mismatch", detail: `unsupported integrity algorithm ${String(integrity.algorithm)}` });
  }
  if (sealed !== recomputed) {
    violations.push({ code: "integrity_mismatch", detail: `bundle hash ${sealed ?? "<missing>"} != recomputed ${recomputed}` });
  }

  // 2. Per-artifact content address (only embedded artifacts carry bytes to re-hash).
  const artifacts = Array.isArray(bundle.artifacts) ? bundle.artifacts : [];
  let embedded = 0;
  for (const artifact of artifacts) {
    if (!isRecord(artifact) || !isRecord(artifact.storage)) {
      continue;
    }
    const name = typeof artifact.name === "string" ? artifact.name : "<unnamed>";
    if (typeof artifact.sha256 !== "string" || !SHA256_HEX.test(artifact.sha256) || !Number.isInteger(artifact.bytes) || (artifact.bytes as number) < 0) {
      violations.push({ code: "artifact_malformed", detail: `artifact ${name}: sha256/bytes are not a valid content address`, ref: name });
    }
    if (artifact.storage.embedded !== true) {
      continue;
    }
    embedded += 1;
    const content = artifact.storage.content;
    if (typeof content !== "string") {
      violations.push({ code: "artifact_content_missing", detail: `embedded artifact ${name} has no content`, ref: name });
      continue;
    }
    // Lenient decode is safe: any tamper (a flipped char, injected junk) changes the decoded bytes,
    // so the size + content-address checks below catch it regardless.
    const decoded = fromBase64(content);
    if (decoded.byteLength !== artifact.bytes) {
      violations.push({ code: "artifact_size_mismatch", detail: `artifact ${name}: decoded ${decoded.byteLength} bytes != declared ${String(artifact.bytes)}`, ref: name });
    }
    const digest = sha256Bytes(decoded);
    if (digest !== artifact.sha256) {
      violations.push({ code: "artifact_hash_mismatch", detail: `artifact ${name}: content hashes to ${digest} != declared ${String(artifact.sha256)}`, ref: name });
    }
  }

  // 3. Citation internal consistency (when present).
  if (bundle.citation !== undefined) {
    verifyCitation(bundle.citation, violations);
  }

  // 4. Reconciliation internal consistency (when present).
  if (Array.isArray(bundle.reconciliation)) {
    bundle.reconciliation.forEach((receipt, index) => verifyReconciliation(receipt, index, violations));
  }

  return { ok: violations.length === 0, checkedArtifacts: artifacts.length, embeddedArtifacts: embedded, violations };
}

function verifyCitation(citation: unknown, violations: ProofPackViolation[]): void {
  if (!isRecord(citation) || !isRecord(citation.binding)) {
    violations.push({ code: "citation_inconsistent", detail: "citation block is not a binding + sources object" });
    return;
  }
  const binding = citation.binding;
  const refusals = Array.isArray(binding.refusals) ? binding.refusals : [];
  if (typeof binding.ok === "boolean" && binding.ok !== (refusals.length === 0)) {
    violations.push({ code: "citation_inconsistent", detail: `binding.ok=${String(binding.ok)} disagrees with ${refusals.length} refusal(s)` });
  }
  const sourceIds = new Set((Array.isArray(citation.sources) ? citation.sources : []).map((s) => (isRecord(s) ? s.id : undefined)));
  const bindings = Array.isArray(binding.bindings) ? binding.bindings : [];
  for (const source of Array.isArray(citation.sources) ? citation.sources : []) {
    if (isRecord(source) && (typeof source.artifactHash !== "string" || !SHA256_HEX.test(source.artifactHash))) {
      violations.push({ code: "citation_inconsistent", detail: `source ${String(source.id)} has no valid content address`, ref: String(source.id) });
    }
  }
  for (const claim of bindings) {
    if (!isRecord(claim)) {
      continue;
    }
    const claimId = typeof claim.claimId === "string" ? claim.claimId : "<unknown>";
    const resolved = Array.isArray(claim.resolvedSourceIds) ? claim.resolvedSourceIds : [];
    if (binding.ok === true && resolved.length === 0) {
      violations.push({ code: "citation_inconsistent", detail: `binding.ok=true but claim ${claimId} resolves no source`, ref: claimId });
    }
    for (const sourceId of resolved) {
      if (!sourceIds.has(sourceId)) {
        violations.push({ code: "citation_inconsistent", detail: `claim ${claimId} resolves unknown source ${String(sourceId)}`, ref: claimId });
      }
    }
  }
}

function verifyReconciliation(receipt: unknown, index: number, violations: ProofPackViolation[]): void {
  if (!isRecord(receipt)) {
    violations.push({ code: "reconciliation_inconsistent", detail: `reconciliation[${index}] is not an object`, ref: String(index) });
    return;
  }
  const refusals = Array.isArray(receipt.refusals) ? receipt.refusals : [];
  if (typeof receipt.ok === "boolean" && receipt.ok !== (refusals.length === 0)) {
    violations.push({ code: "reconciliation_inconsistent", detail: `reconciliation[${index}].ok=${String(receipt.ok)} disagrees with ${refusals.length} refusal(s)`, ref: String(index) });
  }
  const failed = (Array.isArray(receipt.checks) ? receipt.checks : []).filter((check) => isRecord(check) && check.passed === false);
  if (receipt.ok === true && failed.length > 0) {
    violations.push({ code: "reconciliation_inconsistent", detail: `reconciliation[${index}].ok=true but ${failed.length} check(s) did not pass`, ref: String(index) });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────────

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTransportRequestId(value: unknown): value is string {
  return typeof value === "string" && TRANSPORT_REQUEST_ID.test(value);
}
