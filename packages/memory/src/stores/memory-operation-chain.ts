/**
 * A SHA-256 hash chain over a memory operation log.
 *
 * Each operation's hash covers the operation and the hash before it, so the chain's last hash (its
 * `head`) commits to the whole log in order. Keep a head somewhere the log's writer cannot edit, and a
 * later copy of the log can be checked against it: a removed, reordered or edited entry before that
 * point changes every hash after it.
 *
 * The chain is computed from the log as it is, not written into it, because a store's log is merged
 * from several writers (`FileMemoryStore`) and a per-entry link minted by one writer would fork. It is
 * stable under content redaction: v2 hashes content, metadata and actor ids by SHA-256, the same
 * digests redaction retains. v1 verification remains available for previously recorded logs, but its
 * raw metadata/actor rule cannot verify those fields once scrubbed; record a v2 chain before erasure.
 *
 * Like the bundle fingerprint, the chain is unkeyed: whoever can rewrite the log can recompute it. It
 * proves the log matches a head you kept elsewhere; it is not a signature.
 */
import type { JsonObject, JsonValue } from "../types.js";
import { memoryContentSha256 } from "./memory-store-guards.js";
import type { MemoryOperation } from "./memory.js";

/** The version of the chain's entry format and hash rule. */
export type MemoryOperationChainVersion = "sha256-v1" | "sha256-v2";

/** A hash chain over an operation log: one hash per operation, in log order. */
export interface MemoryOperationChain {
  readonly version: MemoryOperationChainVersion;
  /** `hashes[i]` covers operations `0..i`; one hash per operation. */
  readonly hashes: readonly string[];
  /** The last hash, or `null` for an empty log. */
  readonly head: string | null;
}

/** What {@link verifyMemoryOperationChain} found. `index` is the first operation that does not match. */
export type MemoryOperationChainVerdict =
  | { readonly ok: true; readonly checked: number; readonly reanchor?: "keyed" }
  | { readonly ok: false; readonly checked: number; readonly index: number; readonly reason: string; readonly reanchor?: "unkeyed" };

/** Verification option allowing a longer log to be checked only through the supplied chain prefix. */
export interface MemoryOperationChainVerifyOptions {
  /**
   * Accept a log that is LONGER than the chain, checking only its first `chain.hashes.length` entries.
   * Use it to prove a newer log still begins with the log a head was recorded for.
   *
   * @default false
   */
  readonly prefix?: boolean;
  /**
   * A store's re-anchor verifier (`memoryChainReanchorVerifier(store)`), for a head recorded before an erase or a tombstone rewrote entries the
   * chain covers. Used with `prefix: true` only, and only when the head does not match the log as it is: the head then verifies when the
   * store's `chain_reanchor` entries link it to the log and their MACs are valid, and the verdict says `reanchor: "keyed"`. A store with no data
   * key (`encryption: false`, in-memory) cannot show the log was not edited: the verdict is `ok: false` with `reanchor: "unkeyed"`.
   */
  readonly reanchor?: MemoryChainReanchorVerifier;
}

/** An operation log that does not match the hash chain it is checked against. */
export class MemoryOperationChainError extends Error {
  readonly code = "MEMORY_OPERATION_CHAIN_MISMATCH";
  constructor(readonly index: number, readonly reason: string) {
    super(
      `Refusing a memory snapshot bundle whose operation chain does not match its operations ` +
        `(first mismatch at operation ${index}: ${reason}). Operations were removed, reordered or edited after export; ` +
        "pass allowFingerprintMismatch: true to restore it anyway."
    );
    this.name = "MemoryOperationChainError";
  }
}

/** Version used when constructing new operation hash chains (sha256-v2). */
export const MEMORY_OPERATION_CHAIN_VERSION: MemoryOperationChainVersion = "sha256-v2";

const REDACTION_KEYS = new Set(["redacted", "beforeSha256", "afterSha256"]);

/**
 * Legacy v1 rule, kept byte-compatible for verification of chains made by earlier releases.
 * Only before/after were digested; metadata and actor ids were retained verbatim.
 */
function memoryOperationChainEntryV1(operation: MemoryOperation): JsonObject {
  const metadata = operation.metadata ?? {};
  const beforeSha256 = operation.before !== undefined ? memoryContentSha256(operation.before) : metadata.beforeSha256;
  const afterSha256 = operation.after !== undefined ? memoryContentSha256(operation.after) : metadata.afterSha256;
  const rest: JsonObject = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!REDACTION_KEYS.has(key) && value !== undefined) rest[key] = value;
  }
  const entry: Record<string, JsonValue | undefined> = {
    id: operation.id,
    kind: operation.kind,
    createdAt: operation.createdAt,
    actorAgentId: operation.actorAgentId,
    actorUserId: operation.actorUserId,
    memoryId: operation.memoryId,
    blockId: operation.blockId,
    linkId: operation.linkId,
    beforeSha256: typeof beforeSha256 === "string" ? beforeSha256 : undefined,
    afterSha256: typeof afterSha256 === "string" ? afterSha256 : undefined,
    metadata: Object.keys(rest).length > 0 ? rest : undefined
  };
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as JsonObject;
}

function chainHash(previous: string | null, operation: MemoryOperation, version = MEMORY_OPERATION_CHAIN_VERSION): string {
  return memoryContentSha256({
    version,
    previous,
    entry: version === "sha256-v1" ? memoryOperationChainEntryV1(operation) : memoryOperationChainEntry(operation)
  });
}

/** Compute the hash chain of an operation log, in the order given. */
export function memoryOperationChain(operations: readonly MemoryOperation[]): MemoryOperationChain {
  const hashes: string[] = [];
  let previous: string | null = null;
  for (const operation of operations) {
    previous = chainHash(previous, operation);
    hashes.push(previous);
  }
  return { version: MEMORY_OPERATION_CHAIN_VERSION, hashes, head: previous };
}

/**
 * Check an operation log against a chain recorded for it. Fails on the first entry whose hash differs,
 * on a log shorter than the chain, and (unless `prefix`) on a log longer than it. A chain of an
 * unknown version throws a `TypeError` rather than reporting a mismatch.
 */
export function verifyMemoryOperationChain(
  operations: readonly MemoryOperation[],
  chain: MemoryOperationChain,
  options: MemoryOperationChainVerifyOptions = {}
): MemoryOperationChainVerdict {
  if (options.reanchor !== undefined && options.prefix === true) { // a head that no longer matches may still verify through the store's re-anchor entries
    if (chain === null || typeof chain !== "object") return { ok: false, checked: 0, index: 0, reason: "the chain is not an object" }; // a null chain or entry fails the verdict, it does not throw
    const malformed = firstMalformedMemoryOperation(operations);
    if (malformed >= 0) return { ok: false, checked: malformed, index: malformed, reason: MALFORMED_OPERATION_REASON };
    const direct = verifyMemoryOperationChain(operations, chain, { prefix: true });
    if (direct.ok) return direct;
    const walked = walkMemoryChainReanchors(operations, chain, options.reanchor);
    return walked.verdict.ok || walked.verdict.reanchor === "unkeyed" || walked.found > 0 ? walked.verdict : direct; // a walk that found anchors and failed says why; with none, the direct reason stands
  }
  if (chain.version !== "sha256-v1" && chain.version !== "sha256-v2") {
    throw new TypeError(`Unsupported memory operation chain version: ${String(chain.version)}`);
  }
  const expected = chain.hashes;
  if (!Array.isArray(expected)) {
    return { ok: false, checked: 0, index: 0, reason: "the chain has no hashes" };
  }
  if ((expected.at(-1) ?? null) !== chain.head) {
    return { ok: false, checked: 0, index: Math.max(0, expected.length - 1), reason: "the chain head is not its last hash" };
  }
  let previous: string | null = null;
  const count = Math.min(operations.length, expected.length);
  for (let index = 0; index < count; index += 1) {
    previous = chainHash(previous, operations[index]!, chain.version);
    if (previous !== expected[index]) {
      return { ok: false, checked: index, index, reason: "the hash differs" };
    }
  }
  if (operations.length < expected.length) {
    return { ok: false, checked: count, index: count, reason: `the log has ${operations.length} operations, the chain ${expected.length}` };
  }
  if (operations.length > expected.length && options.prefix !== true) {
    return { ok: false, checked: count, index: count, reason: `the log has ${operations.length} operations, the chain ${expected.length}` };
  }
  return { ok: true, checked: count };
}

import { memoryAuditDigests, memoryAuditEnvelopeKeys } from "./memory-audit-digests.js";
import { firstMalformedMemoryOperation, MALFORMED_OPERATION_REASON, walkMemoryChainReanchors, type MemoryChainReanchorVerifier } from "./memory-chain-reanchor.js";

/** The v2 entry rule: structural ids plus canonical digests of every scrubbed field. */
export function memoryOperationChainEntry(operation: MemoryOperation): JsonObject {
  const { redacted: _marker, ...digests } = memoryAuditDigests(operation);
  const envelope = Object.fromEntries(Object.entries(operation).filter(([key, value]) =>
    (memoryAuditEnvelopeKeys as readonly string[]).includes(key) && value !== undefined));
  return { ...envelope, ...digests };
}
