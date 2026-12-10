/**
 * Portable memory — a sealed, offline-verifiable export of the store (`omega-portable-memory/v1`, or `/v2`
 * when it also carries memory blocks and links).
 *
 * THE CLAIM THIS MAKES POSSIBLE: a customer can take their accumulated memory and LEAVE, and can
 * check — with no vendor, no server, no network and no key material — that the bundle they carried
 * out is internally consistent: every record, its provenance header and its position hash into the
 * chain and the seal.
 *
 * What that does and does not prove. The seal is an UNKEYED hash chain, so anyone holding the
 * records can recompute it: an edited bundle that is re-exported (re-sealed) verifies. Verification
 * proves "byte-for-byte what the system held" only when the bundle's `seal.bundleHash` is also
 * compared with a copy of that hash kept out of band (recorded at export time, somewhere the
 * bundle's carrier cannot rewrite). Without that comparison it proves internal consistency only.
 *
 * That is a strange thing to ship if your business is retention, which is exactly why it is worth
 * shipping. A hosted vendor's "export" is a JSON dump: it is unverifiable, so it is not evidence,
 * so leaving is an act of faith. This bundle is evidence.
 *
 * ## Shape
 *
 * The bundle is a hash chain over the records in export order — the SAME canonical hasher and the
 * SAME chain discipline as the memory event log (`event-log/hash-chain.ts`), so an operator
 * learns one verification story, not two:
 *
 *   entry[i].contentHash = H(record)                       (the record itself)
 *   entry[i].prevHash    = entry[i-1].entryHash            (genesis anchor at i = 0)
 *   entry[i].entryHash   = H(entry minus entryHash)        (position + content + link)
 *   seal.chainHead       = last entryHash
 *   seal.bundleHash      = H(manifest + entries + operations [+ blocks + links in v2] + chainHead)
 *
 * Consequences, all of which {@link verifyPortableMemoryBundle} detects and NAMES when the chain is
 * not recomputed afterwards: editing a record, deleting one, inserting one, reordering two,
 * stripping a provenance header, or rewriting the seal. A change followed by a full re-seal is
 * caught only by the out-of-band `bundleHash` comparison above, or by a KEYED seal: export with
 * `sealKey` and verify with the same key, and a re-sealed edit fails as `seal_key_mismatch`.
 *
 * ## Recall equivalence — "and it still works over there"
 *
 * Integrity alone proves the bytes travelled. It does not prove the MEMORY travelled: a store that
 * imports every record but ranks them differently has silently taken the value away. So the exporter
 * may record {@link PortableMemoryRecallProbe}s — a query plus the ordered record ids the exporting
 * store returned — and the importer re-runs them ({@link verifyPortableMemoryRecall}). A bundle that
 * verifies AND replays is a memory that actually moved.
 *
 * Everything in this module is pure and synchronous except the two probe helpers, which need a store
 * to search. {@link verifyPortableMemoryBundle} in particular does no I/O of any kind.
 */

import { hashCanonical } from "./event-log/index.js";
import { assertPersistableMemoryBlock, assertPersistableMemoryLink, isMemoryOperation, isMemoryRecord,
  type MemoryBlock, type MemoryLink, type MemoryOperation, type MemoryStore } from "./stores/memory.js";
import { readMemoryProvenance } from "./memory-provenance.js";
import {
  checkPortableMemoryKeyedSeal,
  createPortableMemoryKeyedSeal,
  type PortableMemoryKeyedSeal,
  type PortableMemorySealKey
} from "./memory-portability-seal-key.js";
import type { JsonObject, MemoryQuery, MemoryRecord } from "./types.js";

/** Version identifier for portable record bundles without the v2 block and link payloads. */
export const OMEGA_PORTABLE_MEMORY_PROTOCOL = "omega-portable-memory/v1" as const;

/**
 * The protocol of a bundle that also carries memory blocks and links (sealed into `bundleHash`). A store
 * with no blocks and no links still exports v1, byte for byte as before; a verifier that predates v2
 * reports a v2 bundle as `unknown_protocol` instead of mistaking it for an edited one.
 */
export const OMEGA_PORTABLE_MEMORY_PROTOCOL_V2 = "omega-portable-memory/v2" as const;

/** The `prevHash` of the first entry: a fixed, domain-separated anchor. */
export const OMEGA_PORTABLE_MEMORY_GENESIS_HASH = hashCanonical(`${OMEGA_PORTABLE_MEMORY_PROTOCOL}:genesis`);

/** One sealed record in the bundle. */
export interface PortableMemoryEntry {
  readonly seq: number;
  readonly recordId: string;
  readonly record: MemoryRecord;
  /** True when the record carried a provenance header at export. Sealed, so it cannot be lost quietly. */
  readonly provenanceStamped: boolean;
  readonly contentHash: string;
  readonly prevHash: string;
  readonly entryHash: string;
}

/** A recorded recall, so an importer can prove the memory ranks the same elsewhere. */
export interface PortableMemoryRecallProbe {
  readonly query: MemoryQuery;
  /** The ordered record ids the exporting store returned for `query`. */
  readonly expectedRecordIds: readonly string[];
}

/** Export identity, timestamp, counts, scopes, and optional recall probes carried with a portable bundle. */
export interface PortableMemoryManifest {
  readonly exportedAt: string;
  readonly exporterId: string;
  readonly recordCount: number;
  readonly operationCount: number;
  /** Distinct scopes present, sorted. A quick human sanity check on what left the building. */
  readonly scopes: readonly string[];
  /** Records carrying a provenance header. `recordCount - provenanceStampedCount` is the audit hole. */
  readonly provenanceStampedCount: number;
  readonly recallProbes: readonly PortableMemoryRecallProbe[];
  readonly note?: string;
}

/** Canonical-JSON SHA-256 chain and bundle hashes, with an optional keyed HMAC; unkeyed hashes do not authenticate an exporter. */
export interface PortableMemorySeal {
  readonly algorithm: "sha256-canonical-json";
  readonly chainHead: string;
  readonly bundleHash: string;
  /** Present when the bundle was exported with `sealKey`: an HMAC over `bundleHash`. */
  readonly keyed?: PortableMemoryKeyedSeal;
}

/** Portable records, operation history, manifest, and seal; v2 additionally carries blocks and links. */
export interface PortableMemoryBundle {
  readonly protocol: typeof OMEGA_PORTABLE_MEMORY_PROTOCOL | typeof OMEGA_PORTABLE_MEMORY_PROTOCOL_V2;
  readonly manifest: PortableMemoryManifest;
  readonly entries: readonly PortableMemoryEntry[];
  /** The store's own operation log — the audit chain, carried out with the records. */
  readonly operations: readonly MemoryOperation[];
  /** The store's memory blocks. Present (with `links`) in a v2 bundle only. */
  readonly blocks?: readonly MemoryBlock[];
  /** The store's typed links. Present (with `blocks`) in a v2 bundle only. */
  readonly links?: readonly MemoryLink[];
  /**
   * Ids erased from the exporting store (its tombstone list). Present only when something was erased, and
   * sealed with the bundle. The importer refuses a record with an id in its own list and adds these ids to it.
   */
  readonly erasedIds?: readonly string[];
  readonly seal: PortableMemorySeal;
}

/** Identifiers for portable-bundle shape, chain, provenance, operation, and keyed-seal failures. */
export type PortableMemoryViolationCode =
  | "unknown_protocol"
  | "malformed_bundle"
  | "manifest_count_mismatch"
  | "non_contiguous_seq"
  | "record_shape_invalid"
  | "record_id_mismatch"
  | "content_hash_mismatch"
  | "prev_hash_mismatch"
  | "entry_hash_mismatch"
  | "provenance_stripped"
  | "chain_head_mismatch"
  | "bundle_hash_mismatch"
  | "operation_orphan"
  | "seal_unkeyed"
  | "seal_key_mismatch";

/** A bundle verification finding with optional entry sequence and record identity. */
export interface PortableMemoryViolation {
  readonly code: PortableMemoryViolationCode;
  readonly detail: string;
  readonly seq?: number;
  readonly recordId?: string;
}

/** Bundle verification outcome, number of entries checked, and detected violations. */
export interface PortableMemoryVerification {
  readonly ok: boolean;
  readonly checkedEntries: number;
  readonly violations: readonly PortableMemoryViolation[];
}

/** Options for `exportPortableMemoryBundle` and `exportPortableMemoryBundleFromStore`. */
export interface ExportPortableMemoryOptions {
  /** Who produced the bundle (a system or store name). Recorded in the manifest and sealed. */
  readonly exporterId: string;
  /**
   * Operation-log entries to carry in the bundle, sealed with it. `exportPortableMemoryBundle`
   * carries none when omitted; `exportPortableMemoryBundleFromStore` then reads the store's own
   * `listOperations()` when it has one.
   */
  readonly operations?: readonly MemoryOperation[];
  /**
   * Memory blocks to seal into the bundle. `exportPortableMemoryBundleFromStore` reads the store's
   * `listBlocks()` when it has one. When blocks and links are both empty the bundle is v1, without them.
   */
  readonly blocks?: readonly MemoryBlock[];
  /** Typed links to seal into the bundle; read from the store's `listLinks()` by the store export. */
  readonly links?: readonly MemoryLink[];
  /** Erased record ids to seal into the bundle; `exportPortableMemoryBundleFromStore` reads the store's `erasedIds()` when it has one. */
  readonly erasedIds?: readonly string[];
  /**
   * Queries with the record ids the exporting store returned for them, in rank order (build them
   * with `captureMemoryRecallProbes`). `verifyPortableMemoryRecall` re-runs each on the importing
   * store and compares the recalled contents. When omitted, the bundle carries no probes and recall
   * cannot be checked after import.
   *
   * @default []
   */
  readonly recallProbes?: readonly PortableMemoryRecallProbe[];
  /** Free-text note recorded in the manifest. When omitted, the manifest has none. */
  readonly note?: string;
  /**
   * Clock for the manifest's `exportedAt`, returning an ISO-8601 timestamp. Defaults to
   * `new Date().toISOString()`.
   */
  readonly now?: () => string;
  /**
   * Secret for a keyed seal (HMAC-SHA256 over the bundle hash). A verifier given the same key then
   * refuses an edited bundle even when every unkeyed hash was recomputed. When omitted, the seal is
   * unkeyed, as before.
   */
  readonly sealKey?: PortableMemorySealKey;
  /** Label recorded with the keyed seal so a verifier can pick its key. Ignored without `sealKey`. */
  readonly sealKeyId?: string;
}

/** Options for `verifyPortableMemoryBundle`. */
export interface VerifyPortableMemoryOptions {
  /** Require a keyed seal made with this secret: a missing or different one is a violation. */
  readonly sealKey?: PortableMemorySealKey;
}

/** Seal a record set into a portable bundle. Pure. */
export function exportPortableMemoryBundle(
  records: readonly MemoryRecord[],
  options: ExportPortableMemoryOptions
): PortableMemoryBundle {
  const now = options.now ?? (() => new Date().toISOString());
  const operations = [...(options.operations ?? [])];
  const blocks = options.blocks ?? [];
  const links = options.links ?? [];
  // Only a bundle that has blocks or links carries them (v2); otherwise it is v1, byte for byte as before.
  const collections = blocks.length > 0 || links.length > 0 ? { blocks: [...blocks], links: [...links] } : {};
  const entries: PortableMemoryEntry[] = [];
  let prevHash = OMEGA_PORTABLE_MEMORY_GENESIS_HASH;
  for (const [index, record] of records.entries()) {
    const unsealed = {
      seq: index,
      recordId: record.id,
      record,
      provenanceStamped: readMemoryProvenance(record) !== undefined,
      contentHash: hashCanonical(record),
      prevHash
    } as const;
    const entryHash = hashCanonical(unsealed);
    entries.push({ ...unsealed, entryHash });
    prevHash = entryHash;
  }
  const manifest: PortableMemoryManifest = {
    exportedAt: now(),
    exporterId: options.exporterId,
    recordCount: entries.length,
    operationCount: operations.length,
    scopes: [...new Set(records.map((record) => record.scope))].sort(),
    provenanceStampedCount: entries.filter((entry) => entry.provenanceStamped).length,
    recallProbes: [...(options.recallProbes ?? [])],
    ...(options.note !== undefined ? { note: options.note } : {})
  };
  const chainHead = entries.at(-1)?.entryHash ?? OMEGA_PORTABLE_MEMORY_GENESIS_HASH;
  const erasedIds = [...new Set(ownField(options, "erasedIds") ?? [])]; // the options' own list: a prototype that carries one seals nothing
  const erasure = erasedIds.length > 0 ? { erasedIds } : {}; // absent unless something was erased: other bundles hash as before
  const bundleHash = hashCanonical({ manifest, entries, operations, ...collections, ...erasure, chainHead });
  return {
    protocol: "blocks" in collections ? OMEGA_PORTABLE_MEMORY_PROTOCOL_V2 : OMEGA_PORTABLE_MEMORY_PROTOCOL,
    manifest,
    entries,
    operations,
    ...collections,
    ...erasure,
    seal: {
      algorithm: "sha256-canonical-json",
      chainHead,
      bundleHash,
      ...(options.sealKey !== undefined
        ? { keyed: createPortableMemoryKeyedSeal(bundleHash, options.sealKey, options.sealKeyId) }
        : {})
    }
  };
}

/** Export straight from a store, capturing its operation log when it keeps one. */
export async function exportPortableMemoryBundleFromStore(
  store: MemoryStore,
  options: ExportPortableMemoryOptions
): Promise<PortableMemoryBundle> {
  const records = await store.list();
  const operations =
    options.operations ??
    ("listOperations" in store && typeof (store as { listOperations?: unknown }).listOperations === "function"
      ? await (store as unknown as { listOperations(): Promise<MemoryOperation[]> }).listOperations()
      : []);
  const connector = store as MemoryStore & { listBlocks?: () => Promise<MemoryBlock[]>; listLinks?: () => Promise<MemoryLink[]> };
  const blocks = options.blocks ?? (typeof connector.listBlocks === "function" ? await connector.listBlocks() : undefined);
  const links = options.links ?? (typeof connector.listLinks === "function" ? await connector.listLinks() : undefined);
  const ledger = store as { erasedIds?: () => Promise<readonly string[]> };
  const erasedIds = ownField(options, "erasedIds") ?? (typeof ledger.erasedIds === "function" ? await ledger.erasedIds() : undefined);
  return exportPortableMemoryBundle(records, { ...options, operations,
    ...(blocks !== undefined ? { blocks } : {}), ...(links !== undefined ? { links } : {}),
    ...(erasedIds !== undefined ? { erasedIds } : {}) });
}

/**
 * Verify a bundle OFFLINE. No store, no network, no clock; key material only to check a keyed seal.
 *
 * Reports EVERY violation it finds rather than the first, so a person auditing a departure sees the
 * whole picture in one pass.
 */
export function verifyPortableMemoryBundle(
  bundle: unknown,
  options: VerifyPortableMemoryOptions = {}
): PortableMemoryVerification {
  const violations: PortableMemoryViolation[] = [];
  if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) {
    return { ok: false, checkedEntries: 0, violations: [{ code: "malformed_bundle", detail: "bundle is not an object" }] };
  }
  const candidate = bundle as Partial<PortableMemoryBundle>;
  if (candidate.protocol !== OMEGA_PORTABLE_MEMORY_PROTOCOL && candidate.protocol !== OMEGA_PORTABLE_MEMORY_PROTOCOL_V2) {
    return {
      ok: false,
      checkedEntries: 0,
      violations: [{
        code: "unknown_protocol",
        detail: `expected ${OMEGA_PORTABLE_MEMORY_PROTOCOL} or ${OMEGA_PORTABLE_MEMORY_PROTOCOL_V2}, saw ${String(candidate.protocol)}`
      }]
    };
  }
  // v1 carries no blocks or links; v2 carries both arrays. Anything else is not a bundle this code wrote.
  const carriesCollections = candidate.protocol === OMEGA_PORTABLE_MEMORY_PROTOCOL_V2;
  if (carriesCollections ? !Array.isArray(candidate.blocks) || !Array.isArray(candidate.links)
    : candidate.blocks !== undefined || candidate.links !== undefined) {
    return {
      ok: false,
      checkedEntries: 0,
      violations: [{ code: "malformed_bundle", detail: `${candidate.protocol} ${carriesCollections ? "needs" : "cannot carry"} blocks and links` }]
    };
  }
  const candidateErased = ownField(candidate, "erasedIds"); // own only: a polluted prototype's erasedIds is no part of the bundle
  if (candidateErased !== undefined && (!Array.isArray(candidateErased) || candidateErased.some((id) => typeof id !== "string" || id === ""))) {
    return { ok: false, checkedEntries: 0, violations: [{ code: "malformed_bundle", detail: "erasedIds is not a list of record ids" }] };
  }
  const manifest = candidate.manifest;
  const entries = candidate.entries;
  const seal = candidate.seal;
  const operations = candidate.operations;
  if (
    !isPlainObject(manifest) ||
    !Array.isArray(entries) ||
    !isPlainObject(seal) ||
    !Array.isArray(operations) ||
    !Array.isArray(manifest.recallProbes) ||
    typeof seal.bundleHash !== "string" ||
    typeof seal.chainHead !== "string" ||
    seal.algorithm !== "sha256-canonical-json"
  ) {
    return { ok: false, checkedEntries: 0, violations: [{ code: "malformed_bundle", detail: "manifest, entries, operations or seal is missing" }] };
  }

  if (manifest.recordCount !== entries.length) {
    violations.push({
      code: "manifest_count_mismatch",
      detail: `manifest declares ${manifest.recordCount} records, bundle carries ${entries.length}`
    });
  }
  if (manifest.operationCount !== operations.length) {
    violations.push({
      code: "manifest_count_mismatch",
      detail: `manifest declares ${manifest.operationCount} operations, bundle carries ${operations.length}`
    });
  }

  let expectedPrev = OMEGA_PORTABLE_MEMORY_GENESIS_HASH;
  const seenIds = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      violations.push({ code: "record_shape_invalid", detail: `entry ${index} is not an object`, seq: index });
      continue;
    }
    if (entry.seq !== index) {
      violations.push({ code: "non_contiguous_seq", detail: `entry at position ${index} declares seq ${entry.seq}`, seq: entry.seq });
    }
    if (!isMemoryRecord(entry.record)) {
      violations.push({ code: "record_shape_invalid", detail: `entry ${index} does not hold a valid MemoryRecord`, seq: index });
      expectedPrev = entry.entryHash;
      continue;
    }
    if (seenIds.has(entry.record.id)) violations.push({ code: "record_id_mismatch", detail: `duplicate record ${entry.record.id}`, seq: index });
    seenIds.add(entry.record.id);
    if (entry.recordId !== entry.record.id) {
      violations.push({ code: "record_id_mismatch", detail: `entry declares ${entry.recordId} but holds ${entry.record.id}`, seq: index, recordId: entry.recordId });
    }
    if (hashCanonical(entry.record) !== entry.contentHash) {
      violations.push({ code: "content_hash_mismatch", detail: "record content was altered after export", seq: index, recordId: entry.record.id });
    }
    if (entry.provenanceStamped && readMemoryProvenance(entry.record) === undefined) {
      violations.push({ code: "provenance_stripped", detail: "the sealed record was provenance-stamped and no longer is", seq: index, recordId: entry.record.id });
    }
    if (entry.prevHash !== expectedPrev) {
      violations.push({ code: "prev_hash_mismatch", detail: "chain link broken (an entry was inserted, removed or reordered)", seq: index, recordId: entry.record.id });
    }
    const recomputed = hashCanonical({
      seq: entry.seq,
      recordId: entry.recordId,
      record: entry.record,
      provenanceStamped: entry.provenanceStamped,
      contentHash: entry.contentHash,
      prevHash: entry.prevHash
    });
    if (recomputed !== entry.entryHash) {
      violations.push({ code: "entry_hash_mismatch", detail: "entry seal does not cover its own contents", seq: index, recordId: entry.record.id });
    }
    expectedPrev = entry.entryHash;
  }

  const chainHead = entries.at(-1)?.entryHash ?? OMEGA_PORTABLE_MEMORY_GENESIS_HASH;
  if (seal.chainHead !== chainHead) {
    violations.push({ code: "chain_head_mismatch", detail: `seal head ${seal.chainHead} != recomputed ${chainHead}` });
  }
  for (const [kind, items, assertValid] of [
    ["block", candidate.blocks ?? [], assertPersistableMemoryBlock],
    ["link", candidate.links ?? [], assertPersistableMemoryLink]
  ] as const) {
    for (const item of items) {
      try {
        (assertValid as (value: unknown) => unknown)(item);
        if (seenIds.has(item.id)) throw new Error(`duplicate id ${item.id}`);
        seenIds.add(item.id);
      } catch {
        violations.push({ code: "malformed_bundle", detail: `invalid or duplicate ${kind}` });
      }
    }
  }
  if (operations.some((operation) => !isMemoryOperation(operation))) {
    return { ok: false, checkedEntries: entries.length, violations: [...violations, { code: "malformed_bundle", detail: "invalid operation" }] };
  }
  const recomputedBundle = hashCanonical({ manifest, entries, operations,
    ...(candidate.blocks !== undefined ? { blocks: candidate.blocks } : {}),
    ...(candidate.links !== undefined ? { links: candidate.links } : {}),
    ...(candidateErased !== undefined ? { erasedIds: candidateErased } : {}), chainHead: seal.chainHead });
  if (seal.bundleHash !== recomputedBundle) {
    violations.push({ code: "bundle_hash_mismatch", detail: `bundle hash ${seal.bundleHash} != recomputed ${recomputedBundle}` });
  }
  if (options.sealKey !== undefined) {
    const keyed = checkPortableMemoryKeyedSeal(recomputedBundle, seal.keyed, options.sealKey);
    if (keyed === "missing") {
      violations.push({ code: "seal_unkeyed", detail: "a keyed seal was required, and the bundle carries none" });
    } else if (keyed === "mismatch") {
      violations.push({ code: "seal_key_mismatch", detail: "the keyed seal does not match this bundle under the given key" });
    }
  }

  for (const entry of entries) {
    if (isPlainObject(entry) && typeof entry.recordId === "string" && candidateErased?.includes(entry.recordId) === true) {
      violations.push({ code: "malformed_bundle", detail: `record ${entry.recordId} is in the bundle and in its erased list`, recordId: entry.recordId });
    }
  }
  const erasedIds = recordsErasedByTheLog(operations);
  for (const operation of operations) {
    if (operation.memoryId !== undefined && !seenIds.has(operation.memoryId) && !erasedIds.has(operation.memoryId)) {
      violations.push({
        code: "operation_orphan",
        detail: `operation ${operation.id} (${operation.kind}) references record ${operation.memoryId}, which is not in the bundle`,
        recordId: operation.memoryId
      });
    }
  }

  return { ok: violations.length === 0, checkedEntries: entries.length, violations };
}

/** One-block human summary of a verification, for a CLI or a report. */
export function formatPortableMemoryVerification(verification: PortableMemoryVerification): string {
  const head = `portable-memory verify: ${verification.ok ? "OK" : "FAILED"} (${verification.checkedEntries} entries, ${verification.violations.length} violation(s))`;
  const body = verification.violations.map(
    (violation) => `  ${violation.code}${violation.recordId !== undefined ? ` [${violation.recordId}]` : ""}: ${violation.detail}`
  );
  return [head, ...body].join("\n");
}

/** Metadata projection of the bundle seal, for stamping onto an imported record or a receipt. */
export function portableMemorySealToJson(bundle: PortableMemoryBundle): JsonObject {
  return {
    protocol: bundle.protocol,
    exportedAt: bundle.manifest.exportedAt,
    exporterId: bundle.manifest.exporterId,
    recordCount: bundle.manifest.recordCount,
    chainHead: bundle.seal.chainHead,
    bundleHash: bundle.seal.bundleHash
  } as JsonObject;
}

/**
 * The records the bundle's OWN operation log says were deleted: ids whose last operation in the log
 * is a `record.delete`. A store that deletes a record keeps its `record.put` and `record.delete` in
 * the operation log (redacted, after a verifiable erasure), so an honest export carries that history
 * without the record. Those operations are the evidence of the deletion, not orphans. A record that
 * is absent with no closing `record.delete` — dropped from the entries while its history was kept —
 * is still reported as `operation_orphan`. Appending a forged delete to excuse it breaks
 * `bundleHash`; a full re-seal is caught only by the out-of-band hash comparison (module header).
 */
function recordsErasedByTheLog(operations: readonly MemoryOperation[]): ReadonlySet<string> {
  const lastKindById = new Map<string, string>();
  for (const operation of operations) {
    if (operation.memoryId !== undefined) {
      lastKindById.set(operation.memoryId, operation.kind);
    }
  }
  return new Set([...lastKindById].filter(([, kind]) => kind === "record.delete").map(([id]) => id));
}

function isPlainObject<T>(value: T | null | undefined): value is T {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./internal/own-fields.js";
