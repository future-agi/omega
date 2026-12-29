// Omega Agent Harness OS - promotion decision ledger (Phase 8A durable, Phase 2E tamper-evident).
//
// The promotion kernel is a set of PURE functions (`decidePromotion` /
// `evaluatePromotionPolicy`); it holds no state. The `/os` control plane's
// `promotions` plane therefore has nothing to read unless the runtime keeps the
// decisions it mints. This is that store: an append-only, insertion-ordered
// ledger. When a `filePath` is given it is DURABLE - every decision (promote AND
// refusal) is appended synchronously to a JSONL and reloaded on the next boot, so
// refusals are durable, not silent. Without a `filePath` it is pure in-memory.
//
// SCHEMA v2 (Phase 2E.2/2E.4 - evidence-grade hash chain):
//   - WHY v2: a JSONL a human can edit is a log, not evidence. Every entry written
//     since v2 carries { v: 2, seq, prevHash, hash } where
//     `hash = sha256(canonical({ v, seq, prevHash, decision, recordedAt }))` and
//     `prevHash` is the previous entry's `hash` (the first chained entry links to
//     the fixed anchor "genesis"). Editing, reordering, inserting, or deleting any
//     chained line except the newest breaks the recomputation, and `verifyChain()`
//     (which re-reads the file or entry store) reports the first broken seq.
//     Refusals are FIRST-CLASS chain entries: a reject/keep_trying/needs_human
//     decision is hashed and linked exactly like a promote, so a refusal cannot be
//     silently excised from history.
//   - LEGACY (v1): entries written before v2 have only { decision, recordedAt } and
//     no hash. On reload they are accepted verbatim as a LEGACY PREFIX - never
//     dropped and never retro-fitted with fabricated hashes (that would be
//     manufacturing evidence). `verifyChain()` reports their count honestly via
//     `legacyPrefix`; the v2 chain starts from "genesis" after the prefix. A legacy
//     -shaped entry appearing AFTER the chain has started is treated as tampering
//     (a stripped v2 line), not as legacy - fail closed.
//   - Rehydration: reload derives the last on-disk chained hash/seq, so the next
//     `record()` after a restart links to it and the chain spans process lifetimes.
//
// Canonicalization + sha256 are the house helpers from the memory hash chain
// (`../memory/hash-chain.ts`) - one hashing discipline across the OS.

import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import type { PromotionDecision } from "../../harness-os-contracts.js";
import { hashCanonical } from "../../harness-os-memory-event-log.js";
import { createLockFile, lockOwnerIsGone, lockOwnerRecord, readLockFile, releaseLockFile, removeStaleLockFile } from "../../lock-file.js";
import { createJsonlAppendLatch } from "./jsonl-append-latch.js";
import { appendJsonlSync, ensureParentDir, readJsonlSync, syncJsonlDurabilitySync } from "./persistence.js";

/** The `prevHash` anchor of the first chained (v2) entry after any legacy prefix. */
export const PROMOTION_LEDGER_GENESIS_HASH = "genesis";

/**
 * One recorded promotion decision plus the wall-time it was appended. Chain
 * fields (`v`/`seq`/`prevHash`/`hash`) are present on every entry written since
 * schema v2 and absent on legacy v1 entries reloaded from older files.
 */
export interface PromotionLedgerEntry {
  /** Entry schema version. `2` = hash-chained. Absent = legacy v1 (pre-chain). */
  readonly v?: 2;
  /** 0-based, contiguous position within the v2 chain. Absent on legacy entries. */
  readonly seq?: number;
  /** The previous chained entry's `hash`, or {@link PROMOTION_LEDGER_GENESIS_HASH}. */
  readonly prevHash?: string;
  /** sha256 over canonical `{ v, seq, prevHash, decision, recordedAt }`. */
  readonly hash?: string;
  readonly decision: PromotionDecision;
  readonly recordedAt: string;
}

/** A {@link PromotionLedgerEntry} with every v2 chain field present. */
export interface ChainedPromotionLedgerEntry extends PromotionLedgerEntry {
  readonly v: 2;
  readonly seq: number;
  readonly prevHash: string;
  readonly hash: string;
}

/** Which invariant broke when {@link PromotionChainVerification} is invalid. */
export type PromotionChainBreakReason =
  | "content_hash_mismatch"
  | "prev_hash_mismatch"
  | "non_contiguous_seq"
  | "legacy_after_chain_start"
  | "malformed_entry";

/** Outcome of {@link PromotionLedger.verifyChain}: proof the ledger is intact. */
export interface PromotionChainVerification {
  /** True only when every chained entry rehashes and links correctly. */
  readonly valid: boolean;
  /** How many v2 entries were fully verified (stops at the first break). */
  readonly checkedEntries: number;
  /** Count of accepted legacy v1 entries before the chain starts (unverifiable, reported honestly). */
  readonly legacyPrefix: number;
  /** The chain seq at which verification first broke, when `valid` is false. */
  readonly brokenAtSeq?: number;
  readonly reason?: PromotionChainBreakReason;
}

/** An append-only ledger of promotion decisions minted by the runtime. */
export interface PromotionLedger {
  /** Append a decision (persisting synchronously when file-backed). Returns the decision for chaining. */
  record(decision: PromotionDecision): PromotionDecision;
  /** Every recorded entry in append order (including any reloaded from disk). */
  list(): readonly PromotionLedgerEntry[];
  /** The number of recorded decisions. */
  size(): number;
  /**
   * Recompute every v2 hash + linkage and report the first break (tamper detection). A durable ledger
   * re-reads its JSONL file or entry store on every call, so an edit made while the runtime is up is
   * caught without a reload. Removing the newest entry is NOT detected (there is no length anchor).
   */
  verifyChain(): PromotionChainVerification;
  /** Release runtime-owned persistence resources. Idempotent when implemented by the store. */
  close?(): void;
}

/** Persistence port for append-only promotion-ledger entries. */
export interface PromotionLedgerStore {
  /** Reload prior entries in append order. */
  load(): readonly PromotionLedgerEntry[];
  /** Append one already-sealed ledger entry synchronously. */
  append(entry: ChainedPromotionLedgerEntry): void;
  /** Release store-owned resources such as SQLite handles. */
  close?(): void;
}

/** Options for {@link createPromotionLedger}. */
export interface PromotionLedgerOptions {
  /** JSONL file to append to and reload from. Absent = pure in-memory. */
  readonly filePath?: string;
  /** Structured persistence backend. Mutually exclusive with `filePath`. */
  readonly entryStore?: PromotionLedgerStore;
}

/**
 * Create a promotion ledger. When `options.filePath` is set, prior decisions are
 * reloaded from disk on construction (torn last line tolerated), the hash chain
 * is rehydrated from the last chained entry on disk, and each new decision is
 * appended synchronously as a chained v2 entry. File-backed appends and snapshots
 * use a cooperative local-filesystem lock (five-second acquisition timeout); the
 * tail is reloaded and validated inside the append critical section. A failed
 * append fences that instance and preserves its last acknowledged read snapshot.
 * Custom `entryStore` implementations still own their serialization contract.
 *
 * @param nowIso injected ISO clock so entry timestamps are deterministic in tests.
 */
export function createPromotionLedger(nowIso: () => string, options: PromotionLedgerOptions = {}): PromotionLedger {
  const filePath = options.filePath;
  const entryStore = options.entryStore;
  if (filePath !== undefined && entryStore !== undefined) {
    throw new Error("PromotionLedger cannot use both filePath and entryStore persistence.");
  }
  let entries: PromotionLedgerEntry[] = [];
  const appendLatch = createJsonlAppendLatch();
  const readFile = filePath === undefined ? undefined : createJsonlPrefixReader<PromotionLedgerEntry>(filePath); let checked = CHAIN_START, failedFileAppend = false;
  let nextSeq = 0;
  let lastHash: string = PROMOTION_LEDGER_GENESIS_HASH;
  function adopt(loaded: readonly PromotionLedgerEntry[]): void {
    entries = [...loaded];
    nextSeq = 0;
    lastHash = PROMOTION_LEDGER_GENESIS_HASH;
    for (const entry of entries) {
      if (isChainedEntry(entry)) {
        nextSeq = entry.seq + 1;
        lastHash = entry.hash;
      }
    }
  }
  if (entryStore !== undefined) {
    adopt(entryStore.load());
  } else if (filePath !== undefined) {
    withPromotionFileLock(filePath, () => {
      syncJsonlDurabilitySync(filePath);
      adopt(readCurrent());
    });
  }
  function append(input: PromotionDecision): PromotionDecision {
    appendLatch.assertWritable(); const decision = wellFormedValue(input); // before the hash: the chain covers what a database can hold
    if (filePath !== undefined) {
      // Reload, verify, seal and fsync under ONE cross-process critical section.
      const current = readCurrent(), verified = verifyChainFrom(current, checked); // only what follows the part already verified, when that is unchanged
      if (!verified.valid) throw new Error("Invalid promotion ledger chain; refusing append.");
      adopt(current); checked = verified;
    }
    const recordedAt = nowIso();
    const seq = nextSeq;
    const prevHash = lastHash;
    const hash = computeEntryHash(seq, prevHash, decision, recordedAt);
    const entry: ChainedPromotionLedgerEntry = { v: 2, seq, prevHash, hash, decision, recordedAt };
    if (entryStore !== undefined) {
      entryStore.append(entry);
    } else if (filePath !== undefined) {
      appendJsonlSync(filePath, entry, { durable: true });
    }
    entries.push(entry);
    nextSeq = seq + 1;
    lastHash = hash;
    return decision;
  }
  function readCurrent(): readonly PromotionLedgerEntry[] { const { records, kept } = readFile!(); if (kept < checked.legacyPrefix + checked.checkedEntries) checked = CHAIN_START; return records; } function refresh(): void {
    if (filePath !== undefined && !failedFileAppend) {
      withPromotionFileLock(filePath, () => adopt(readCurrent()));
    }
  }
  return {
    record(decision: PromotionDecision): PromotionDecision {
      appendLatch.assertWritable();
      if (filePath === undefined) return append(decision);
      try {
        // Fence reload/open failures too, not only errors after write begins.
        return appendLatch.run(() => withPromotionFileLock(filePath, () => append(decision)));
      } catch (error) {
        // A failed instance must not publish its own unacknowledged tail on a read.
        failedFileAppend = true;
        throw error;
      }
    },
    list(): readonly PromotionLedgerEntry[] {
      refresh();
      return entries.slice();
    },
    size(): number {
      refresh();
      return entries.length;
    },
    verifyChain(): PromotionChainVerification {
      // Verify the DURABLE copy when there is one: the in-memory array only proves this process did not
      // edit its own entries, and an edit to the file or table made while the runtime is up would read
      // as intact until the next reload. Same rule as `FileOmegaAuditLogStore.verifyChain`.
      if (entryStore !== undefined) return verifyPromotionChain(entryStore.load());
      if (filePath !== undefined) {
        return withPromotionFileLock(filePath, () => verifyPromotionChain(readJsonlSync<PromotionLedgerEntry>(filePath).records));
      }
      return verifyPromotionChain(entries);
    },
    close(): void {
      entryStore?.close?.();
    }
  };
}

/**
 * Recompute the hash chain over `entries` (append order) and report the first
 * break, if any. Pure - exported so offline auditors can verify a reloaded
 * ledger file without constructing a live ledger.
 */
export function verifyPromotionChain(entries: readonly PromotionLedgerEntry[]): PromotionChainVerification {
  const { lastHash: _lastHash, ...verification } = verifyChainFrom(entries, CHAIN_START);
  return verification;
}

/** How far a chain was found intact: the first `legacyPrefix + checkedEntries` entries, the last of them with `lastHash`. */
interface CheckedChain extends PromotionChainVerification {
  readonly lastHash: string;
}

const CHAIN_START: CheckedChain = { valid: true, checkedEntries: 0, legacyPrefix: 0, lastHash: PROMOTION_LEDGER_GENESIS_HASH };

/** Verify the entries that follow the ones `from` stands for. Those have to be unchanged since `from` was returned. */
function verifyChainFrom(entries: readonly PromotionLedgerEntry[], from: CheckedChain): CheckedChain {
  let { legacyPrefix, checkedEntries, lastHash: expectedPrev } = from;
  let chainStarted = checkedEntries > 0;
  let expectedSeq = checkedEntries;
  for (const entry of entries.slice(legacyPrefix + checkedEntries)) {
    if (isLegacyEntry(entry)) {
      if (!chainStarted) {
        legacyPrefix += 1;
        continue;
      }
      // A hash-less entry after the chain began is a stripped/inserted line, not legacy.
      return broken(checkedEntries, legacyPrefix, expectedSeq, "legacy_after_chain_start");
    }
    if (!isChainedEntry(entry)) {
      // Partial chain fields (e.g. `hash` deleted but `v: 2` kept) = tampered shape.
      return broken(checkedEntries, legacyPrefix, expectedSeq, "malformed_entry");
    }
    chainStarted = true;
    if (entry.seq !== expectedSeq) {
      return broken(checkedEntries, legacyPrefix, entry.seq, "non_contiguous_seq");
    }
    if (entry.prevHash !== expectedPrev) {
      return broken(checkedEntries, legacyPrefix, entry.seq, "prev_hash_mismatch");
    }
    if (computeEntryHash(entry.seq, entry.prevHash, entry.decision, entry.recordedAt) !== entry.hash) {
      return broken(checkedEntries, legacyPrefix, entry.seq, "content_hash_mismatch");
    }
    checkedEntries += 1;
    expectedSeq += 1;
    expectedPrev = entry.hash;
  }
  return { valid: true, checkedEntries, legacyPrefix, lastHash: expectedPrev };
}

/** The v2 entry hash: sha256 over the canonical (key-order-independent) content. */
function computeEntryHash(seq: number, prevHash: string, decision: PromotionDecision, recordedAt: string): string {
  return hashCanonical({ v: 2, seq, prevHash, decision, recordedAt });
}

/** True when every v2 chain field is present and well-typed. */
function isChainedEntry(entry: PromotionLedgerEntry): entry is ChainedPromotionLedgerEntry {
  return (
    entry.v === 2 &&
    typeof entry.seq === "number" &&
    Number.isInteger(entry.seq) &&
    entry.seq >= 0 &&
    typeof entry.prevHash === "string" &&
    typeof entry.hash === "string"
  );
}

/** True for a pre-chain v1 shape: no chain field at all (NOT a partially stripped v2). */
function isLegacyEntry(entry: PromotionLedgerEntry): boolean {
  return entry.v === undefined && entry.seq === undefined && entry.prevHash === undefined && entry.hash === undefined;
}

function broken(checkedEntries: number, legacyPrefix: number, brokenAtSeq: number, reason: PromotionChainBreakReason): CheckedChain {
  return { valid: false, checkedEntries, legacyPrefix, brokenAtSeq, reason, lastHash: PROMOTION_LEDGER_GENESIS_HASH };
}

/** Local-filesystem lock; it does not age-steal a live, unknown, or other-host owner. */
function withPromotionFileLock<T>(filePath: string, run: () => T): T {
  ensureParentDir(filePath);
  let canonicalPath: string;
  try {
    canonicalPath = realpathSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    canonicalPath = join(realpathSync(dirname(filePath)), basename(filePath));
  }
  const lockPath = `${canonicalPath}.promotion.lock`;
  const host = hostname();
  const content = lockOwnerRecord({ hostname: host });
  const deadline = performance.now() + 5_000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!createLockFile(lockPath, content)) {
    const current = readLockFile(lockPath);
    let localOwner = false;
    if (current !== undefined) {
      try { localOwner = JSON.parse(current)?.hostname === host; } catch { /* Unknown owner stays held. */ }
      if (localOwner && lockOwnerIsGone(current) === true) removeStaleLockFile(lockPath, current);
    }
    if (performance.now() >= deadline) throw new Error("Timed out acquiring promotion ledger lock.");
    Atomics.wait(pause, 0, 0, 10);
  }
  try {
    return run();
  } finally {
    releaseLockFile(lockPath, content);
  }
}
import { wellFormedValue } from "../../well-formed-json.js";
import { createJsonlPrefixReader } from "./jsonl-prefix-reader.js";
