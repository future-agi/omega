/**
 * verified-tree-memory.ts — the long-term MEMORY of verified decomposition (not a prompt).
 *
 * Two things worth remembering across attempts and across runs:
 *   (1) DECOMPOSITIONS — how a goal was split into subgoals that led to a VERIFIED rollup. A re-encountered goal
 *       reuses a decomposition that worked instead of re-deriving the tree (and we count reuse so good splits win).
 *   (2) VERIFIED RESULTS — for a (goal, inputs) pair, the output that PASSED its executed certificate, with the
 *       evidence. A re-encountered subproblem is RECALLED, not re-solved — the ratchet that makes the society's
 *       work compound instead of repeating.
 *
 * Durable (file-backed) or in-process. Task knowledge stays OUT: keys are opaque normalized strings supplied by
 * the caller; this module only stores/recalls. Timestamps are injected (no ambient clock) so it is deterministic
 * and testable.
 */
import { readJsonFileSoft, writeJsonFileGuarded } from "./atomic-json-file.js";
import type { JsonValue } from "./types.js";

/** How a node's output was certified (mirrors verified-task-tree's CertificateKind; duplicated to avoid a cycle). */
export type CertificateKind = "execute" | "anchor" | "formal" | "none";

/** A verified result: this output passed an executed certificate for (goalKey, inputHash). */
export interface VerifiedResultRecord {
  readonly goalKey: string;
  readonly inputHash: string;
  readonly output: JsonValue;
  readonly certificateKind: CertificateKind;
  readonly evidence: string;
  readonly verifiedAt?: string;
  readonly hits?: number;
  /** Secret masking changed this record's content: it is a sanitized projection, never replayed as verified. */
  readonly sanitized?: true;
}

/** A decomposition that led to a verified rollup for goalKey, with a reuse counter. */
export interface DecompositionRecord {
  readonly goalKey: string;
  readonly subgoals: readonly string[];
  readonly successCount: number;
  readonly updatedAt?: string;
  /** Secret masking changed these subgoals: a sanitized projection of the split that led to the rollup. */
  readonly sanitized?: true;
}

export interface VerifiedTreeMemory {
  recallVerified(goalKey: string, inputHash: string): VerifiedResultRecord | undefined;
  saveVerified(record: Omit<VerifiedResultRecord, "hits">): void;
  recallDecomposition(goalKey: string): DecompositionRecord | undefined;
  /** Record that splitting goalKey into these subgoals led to a verified rollup (increments successCount). */
  saveDecomposition(goalKey: string, subgoals: readonly string[]): void;
  snapshot(): { verified: VerifiedResultRecord[]; decompositions: DecompositionRecord[] };
}

/** Deterministic, dependency-free string hash (djb2) — stable across runs/processes for memory keys. */
export function stableKeyHash(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i += 1) h = (((h << 5) + h) ^ input.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** Normalize a free-text goal into a stable identity key (lowercase, whitespace-collapsed, hashed). */
export function goalKeyOf(goal: string): string {
  return stableKeyHash(goal.trim().toLowerCase().replace(/\s+/g, " "));
}

/** Hash arbitrary input/context into a stable key for the verified-result cache. */
export function inputHashOf(input: JsonValue | undefined): string {
  return stableKeyHash(input === undefined ? "" : JSON.stringify(ownJsonCopy(input))); // no inherited toJSON rewrites the key
}

interface MemoryState {
  verified: Map<string, VerifiedResultRecord>; // key = goalKey + ":" + inputHash
  decompositions: Map<string, DecompositionRecord>; // key = goalKey
}

function emptyState(): MemoryState {
  return { verified: new Map(), decompositions: new Map() };
}

function applyVerified(state: MemoryState, record: Omit<VerifiedResultRecord, "hits">): void {
  const key = `${record.goalKey}:${record.inputHash}`;
  const prior = state.verified.get(key);
  state.verified.set(key, { ...record, hits: prior?.hits ?? 0 });
}

function applyDecomposition(state: MemoryState, goalKey: string, subgoals: readonly string[], now?: () => string, sanitized = false): void {
  const prior = state.decompositions.get(goalKey);
  // Same split repeated ⇒ bump its successCount (reuse signal); a different split replaces (latest verified wins).
  const same = prior !== undefined && prior.subgoals.length === subgoals.length && prior.subgoals.every((s, i) => s === subgoals[i]);
  state.decompositions.set(goalKey, {
    goalKey,
    subgoals: [...subgoals],
    successCount: same ? prior!.successCount + 1 : 1,
    ...(now !== undefined ? { updatedAt: now() } : {}),
    ...(sanitized || (same && prior!.sanitized === true) ? { sanitized: true as const } : {}),
  });
}

abstract class BaseVerifiedTreeMemory implements VerifiedTreeMemory {
  protected abstract read(): MemoryState;
  protected abstract write(state: MemoryState): void;
  protected readonly now?: () => string;
  constructor(now?: () => string) { if (now !== undefined) this.now = now; }
  /** A record as it is stored; {@link FileVerifiedTreeMemory} masks its content fields when given held values. */
  protected stored(record: VerifiedResultRecord): VerifiedResultRecord { return record; }
  /** Subgoals as they are stored, and whether masking changed them. */
  protected storedSubgoals(subgoals: readonly string[]): { readonly subgoals: readonly string[]; readonly sanitized: boolean } { return { subgoals, sanitized: false }; }

  recallVerified(goalKey: string, inputHash: string): VerifiedResultRecord | undefined {
    const state = this.read();
    const key = `${goalKey}:${inputHash}`;
    const rec = state.verified.get(key);
    if (rec === undefined) return undefined;
    const bumped = { ...rec, hits: (rec.hits ?? 0) + 1 };
    state.verified.set(key, bumped);
    this.write(state);
    return bumped;
  }
  saveVerified(record: Omit<VerifiedResultRecord, "hits">): void {
    const state = this.read();
    applyVerified(state, this.stored(this.now !== undefined && record.verifiedAt === undefined ? { ...record, verifiedAt: this.now() } : record));
    this.write(state);
  }
  recallDecomposition(goalKey: string): DecompositionRecord | undefined {
    return this.read().decompositions.get(goalKey);
  }
  saveDecomposition(goalKey: string, subgoals: readonly string[]): void {
    const state = this.read();
    const stored = this.storedSubgoals(subgoals);
    applyDecomposition(state, goalKey, stored.subgoals, this.now, stored.sanitized);
    this.write(state);
  }
  snapshot(): { verified: VerifiedResultRecord[]; decompositions: DecompositionRecord[] } {
    const state = this.read();
    return { verified: [...state.verified.values()], decompositions: [...state.decompositions.values()] };
  }
}

export class InMemoryVerifiedTreeMemory extends BaseVerifiedTreeMemory {
  private state = emptyState();
  protected read(): MemoryState { return this.state; }
  protected write(state: MemoryState): void { this.state = state; }
}

interface SerializedMemory {
  verified: VerifiedResultRecord[];
  decompositions: DecompositionRecord[];
}

/** File-backed verified-tree memory: one JSON document, re-read on each access (concurrency-tolerant for a society). */
export class FileVerifiedTreeMemory extends BaseVerifiedTreeMemory {
  constructor(private readonly filePath: string, now?: () => string, private readonly options: FileVerifiedTreeMemoryOptions = {}) { super(now); }
  protected read(): MemoryState {
    let parsed: SerializedMemory | undefined;
    // A corrupt file is quarantined as <file>.corrupt-<ts> (evidence survives); later saves start a fresh complete file.
    parsed = readJsonFileSoft(this.filePath).value as SerializedMemory | undefined;
    const state = emptyState();
    if (parsed && Array.isArray(parsed.verified)) {
      for (const r of parsed.verified) if (r && typeof r.goalKey === "string") state.verified.set(`${r.goalKey}:${r.inputHash}`, this.stored(r));
    }
    if (parsed && Array.isArray(parsed.decompositions)) {
      for (const d of parsed.decompositions) if (d && typeof d.goalKey === "string") state.decompositions.set(d.goalKey, this.storedDecomposition(d));
    }
    return state;
  }
  protected write(state: MemoryState): void {
    const doc: SerializedMemory = { verified: [...state.verified.values()], decompositions: [...state.decompositions.values()] };
    writeJsonFileGuarded(this.filePath, doc);
  }
  // With held values, every record is read, recalled, snapshotted and written as its field-masked projection.
  protected override stored(record: VerifiedResultRecord): VerifiedResultRecord {
    const values = ownField(this.options, "redactValues");
    return values === undefined ? record : redactVerifiedRecord(record, values, ownField(this.options, "contentFields"));
  }
  protected override storedSubgoals(subgoals: readonly string[]): { readonly subgoals: readonly string[]; readonly sanitized: boolean } {
    const values = ownField(this.options, "redactValues");
    return values === undefined ? { subgoals, sanitized: false } : redactSubgoals(subgoals, values);
  }
  private storedDecomposition(record: DecompositionRecord): DecompositionRecord {
    const values = ownField(this.options, "redactValues");
    return values === undefined ? record : redactDecompositionRecord(record, values);
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField, ownJsonCopy } from "./own-fields.js";
import { canonicalRedactedJson } from "./json-canonical-redaction.js";

/** Options of {@link FileVerifiedTreeMemory}. */
export interface FileVerifiedTreeMemoryOptions {
  /**
   * Held secret values. When given, each record's CONTENT fields (a verified result's output and evidence,
   * a decomposition's subgoals) are masked as the file is read, saved, recalled and snapshotted, including records an
   * earlier version saved unmasked. Identities, hashes and receipts (goalKey, inputHash, certificateKind, verifiedAt,
   * hits, successCount, updatedAt) are never changed. A record whose content masking changed is marked `sanitized`.
   */
  readonly redactValues?: readonly string[]; readonly contentFields?: readonly string[]; // optional code/answer/patch aliases; identities/receipts cannot opt in
}

/**
 * `record` with output, evidence and requested content aliases masked together; every identity and receipt
 * field unchanged, and `sanitized: true` when any content changed (or it was already sanitized).
 */
export function redactVerifiedRecord(record: VerifiedResultRecord, values: readonly string[], contentFields: readonly string[] = ["output", "evidence"]): VerifiedResultRecord {
  // Mask one content tuple: PEM bodies in any field also cover excerpts in siblings, never identities/receipts.
  const fields = verifiedContentFields(contentFields); const content = fields.map((name) => ownField(record, name) as JsonValue ?? null);
  const masked = canonicalRedactedJson(content, { values }) as JsonValue[];
  if (sameJsonContent(masked, content)) return record;
  return projectedRecord(record, fields, masked);
}

/** `subgoals` masked, and whether masking changed any of them. */
export function redactSubgoals(subgoals: readonly string[], values: readonly string[]): { readonly subgoals: readonly string[]; readonly sanitized: boolean } {
  const masked = canonicalRedactedJson([...subgoals], { values }) as string[];
  return { subgoals: masked, sanitized: masked.some((subgoal, index) => subgoal !== subgoals[index]) };
}

function redactDecompositionRecord(record: DecompositionRecord, values: readonly string[]): DecompositionRecord {
  const masked = redactSubgoals(ownField(record, "subgoals") ?? [], values);
  return masked.sanitized ? { ...record, subgoals: masked.subgoals, sanitized: true } : record;
}

/**
 * A whole verified-tree document as {@link FileVerifiedTreeMemory} writes it with held values: every record field-masked,
 * nothing else changed. For writers that serialize the document themselves (the RSI fleet's tree writer).
 */
export function redactVerifiedTreeDocument(
  document: { readonly verified?: readonly VerifiedResultRecord[]; readonly decompositions?: readonly DecompositionRecord[] },
  values: readonly string[], contentFields: readonly string[] = ["output", "evidence"]
): { verified: VerifiedResultRecord[]; decompositions: DecompositionRecord[] } {
  return {
    verified: (ownField(document, "verified") ?? []).map((record) => redactVerifiedRecord(record, values, contentFields)),
    decompositions: (ownField(document, "decompositions") ?? []).map((record) => redactDecompositionRecord(record, values))
  };
}

// Content fields are an explicit schema, not arbitrary caller-selected record fields. Identities/receipts cannot opt in.
function verifiedContentFields(requested: readonly string[]): string[] {
  const fields = ["output", "evidence"];
  for (let at = 0; at < requested.length; at += 1) {
    const name = ownField(requested, at);
    if (name === "output" || name === "evidence") continue;
    if (name !== "code" && name !== "answer" && name !== "patch") throw new Error("omega: not a verified content field; nothing was written.");
    if (!fields.includes(name)) fields.push(name);
  }
  return fields;
}
function projectedRecord(record: VerifiedResultRecord, fields: readonly string[], masked: readonly JsonValue[]): VerifiedResultRecord {
  const out = { ...record, sanitized: true as const };
  for (let at = 0; at < fields.length; at += 1) {
    const name = fields[at]!;
    // Optional aliases stay absent; null is only the internal tuple's absent-field sentinel.
    if (ownField(record, name) !== undefined) Object.defineProperty(out, name, { value: masked[at], enumerable: true, writable: true, configurable: true });
  }
  return out;
}


const contentIsArray = Array.isArray;
const contentKeys = Object.keys;
/** Structural JSON equality, never a serialization protocol (including inherited toJSON). */
function sameJsonContent(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  const leftArray = contentIsArray(left);
  if (leftArray !== contentIsArray(right)) return false;
  if (leftArray) {
    const length = ownField(left, "length") as number;
    if (length !== ownField(right, "length")) return false;
    for (let at = 0; at < length; at += 1) {
      if (!sameJsonContent(ownField(left, at) as JsonValue, ownField(right, at) as JsonValue)) return false;
    }
    return true;
  }
  const leftNames = contentKeys(left);
  const rightNames = contentKeys(right);
  if (leftNames.length !== rightNames.length) return false;
  for (let at = 0; at < leftNames.length; at += 1) {
    const name = ownField(leftNames, at)!;
    if (name !== ownField(rightNames, at)) return false;
    if (!sameJsonContent(ownField(left, name) as JsonValue, ownField(right, name) as JsonValue)) return false;
  }
  return true;
}
