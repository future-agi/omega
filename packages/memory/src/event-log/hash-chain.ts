/**
 * Canonical, key-order-independent hashing and the tamper-evidence chain verifier.
 *
 * Every event carries a `prevEventHash` linking it to its predecessor and its own `eventHash` over
 * its canonical content. {@link verifyMemoryChain} recomputes the chain and reports the first break
 * (edit, reorder, insertion, deletion, or a lost interior line).
 */

import { createHash } from "node:crypto";

import { OMEGA_MEMORY_EVENT_PROTOCOL, type MemoryEvent } from "./types.js";

/** The `prevEventHash` of the genesis (first) event: a fixed, domain-separated anchor. */
export const OMEGA_MEMORY_EVENT_GENESIS_HASH = sha256(`${OMEGA_MEMORY_EVENT_PROTOCOL}:genesis`);

/** Outcome of {@link verifyMemoryChain}: proof the append-only chain is intact. */
export interface MemoryChainVerification {
  readonly ok: boolean;
  readonly checkedEvents: number;
  /** The `seq` at which the chain first breaks, when `ok` is false. */
  readonly brokenAtSeq?: number;
  /** The id of the event at the break, when known. */
  readonly brokenEventId?: string;
  /**
   * Which invariant broke: link mismatch, content hash mismatch, non-contiguous sequence, or, when checked against
   * the anchor, a log cut short of the anchored head (`anchor_ahead`), a different event at the anchored sequence
   * (`anchor_mismatch`), or an anchor file that cannot be read (`anchor_invalid`).
   */
  readonly reason?:
    | "prev_hash_mismatch"
    | "content_hash_mismatch"
    | "non_contiguous_seq"
    | "anchor_ahead"
    | "anchor_mismatch"
    | "anchor_invalid";
}

/** {@link verifyMemoryChain} for a caller that let the content of the events go: `contentHash` gives what {@link computeEventHash} gave for it. */
export function verifyChainLinks<T extends MemoryChainLink>(events: readonly T[], contentHash: (event: T) => string): MemoryChainVerification {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  let expectedPrev = OMEGA_MEMORY_EVENT_GENESIS_HASH;
  for (let index = 0; index < ordered.length; index += 1) {
    const event = ordered[index];
    if (event === undefined) {
      continue;
    }
    if (event.seq !== index) {
      return { ok: false, checkedEvents: index, brokenAtSeq: event.seq, brokenEventId: event.id, reason: "non_contiguous_seq" };
    }
    if (event.prevEventHash !== expectedPrev) {
      return { ok: false, checkedEvents: index, brokenAtSeq: event.seq, brokenEventId: event.id, reason: "prev_hash_mismatch" };
    }
    if (contentHash(event) !== event.eventHash) {
      return { ok: false, checkedEvents: index, brokenAtSeq: event.seq, brokenEventId: event.id, reason: "content_hash_mismatch" };
    }
    expectedPrev = event.eventHash;
  }
  return { ok: true, checkedEvents: ordered.length };
}

/** Recompute an event's content hash (over every field except `eventHash`). */
export function computeEventHash(event: MemoryEvent): string {
  const rest: Record<string, unknown> = { ...event };
  delete rest.eventHash;
  return hashCanonical(rest);
}

/**
 * Returns SHA-256 hex of the JSON serialization of a canonical form: objects are rebuilt from their enumerable own
 * properties with keys recursively sorted (object __proto__ keys omitted) and arrays keep their order. Prototypes and
 * inherited toJSON methods are discarded, so a Date canonicalizes to {}. Cyclic inputs can throw.
 */
export function hashCanonical(value: unknown): string {
  return sha256(stableStringify(value));
}

function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalizeForEventHash(value)); // no prototype anywhere in it: no inherited toJSON runs
}

function canonicalizeForEventHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return Object.setPrototypeOf(value.map(canonicalizeForEventHash), null) as unknown[]; // still an array to JSON
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out = Object.create(null) as Record<string, unknown>; // no prototype: no inherited setter swallows a field
    for (const key of Object.keys(source).sort()) {
      if (key !== "__proto__") out[key] = canonicalizeForEventHash(source[key]); // an own __proto__ never landed in a plain {}
    }
    return out;
  }
  return value;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** What the chain needs of an event, beside the hash of its content. */
export type MemoryChainLink = Pick<MemoryEvent, "id" | "seq" | "prevEventHash" | "eventHash">;

/** Recompute the hash chain over `events` (append order) and report the first break, if any. */
export function verifyMemoryChain(events: readonly MemoryEvent[]): MemoryChainVerification {
  return verifyChainLinks(events, computeEventHash);
}
