/**
 * Moving a portable memory bundle — serialize, parse, import, and prove recall survived the move.
 *
 * Split from `memory-portability.ts` on a real seam: that module produces and PROVES an artifact
 * (seal + offline verification), which must stay small enough to audit by reading. This one is about
 * the artifact travelling — writing it out, taking one in from an untrusted source, replaying it into
 * a destination store, and checking the destination recalls the same things in the same order.
 *
 * The fail-closed rule lives here too: an unverified bundle is REFUSED, never partially applied,
 * because a half-imported memory is worse than none — it looks complete.
 */

import { verifyPortableMemoryBundle, type PortableMemoryBundle, type PortableMemoryRecallProbe, type PortableMemoryVerification, type VerifyPortableMemoryOptions } from "./memory-portability.js";
import { planPortableMemoryImport } from "./memory-portability-import-state.js";
import type { MemoryStore } from "./stores/memory.js";
import { canImportPortableState } from "./stores/memory-portable-state.js";
import { MEMORY_TEMPORAL_METADATA_KEY, readBitemporalEnvelope, type BitemporalEnvelope } from "./temporal/index.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

/** Serialize a bundle. Stable key order, so two exports of the same store are byte-identical. */
export function serializePortableMemoryBundle(bundle: PortableMemoryBundle): string {
  return JSON.stringify(bundle, null, 2);
}

/** Parse an untrusted bundle string. Never throws: a parse failure is a verification violation. */
export function parsePortableMemoryBundle(text: string): { readonly bundle?: PortableMemoryBundle; readonly verification: PortableMemoryVerification } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      verification: { ok: false, checkedEntries: 0, violations: [{ code: "malformed_bundle", detail: `not JSON${jsonFaultPlace(text)}` }] }
    };
  }
  const verification = verifyPortableMemoryBundle(parsed);
  return verification.ok ? { bundle: parsed as PortableMemoryBundle, verification } : { verification };
}

/** Import counts and verification, with optional id remapping and disclosures of carried or omitted state. */
export interface ImportPortableMemoryResult {
  /** Records written. */
  readonly imported: number;
  readonly refused: boolean;
  readonly verification: PortableMemoryVerification;
  /**
   * Source id to the id it has in the target store, for every imported record (and, through
   * `importPortableState`, every block and link). The identity with `preserveIds`. Absent when refused.
   */
  readonly idMap?: Readonly<Record<string, string>>;
  /**
   * Source ids whose bi-temporal `supersedes`/`supersededBy` could not be rewritten: the pointer names a
   * record outside the bundle, or the store has no `applyTemporalEnvelope`. Those pointers keep the old id.
   */
  readonly unremappedTemporalRefs?: readonly string[];
  /**
   * What came along besides the records, through `importPortableState`: blocks, links and operation-log
   * entries from the bundle. The import's own log entries (one per record, block and link) are not counted.
   */
  readonly carried?: { readonly blocks: number; readonly links: number; readonly operations: number };
  /**
   * Parts of the bundle the store could not take. A store without `importPortableState` takes records only
   * (through `put`), so its blocks, links and operation log stay in the bundle.
   */
  readonly notCarried?: readonly ("blocks" | "links" | "operations")[];
  /**
   * Set when the import was refused because the bundle holds records this store erased: their ids as the
   * bundle names them. Nothing was written. Import again with `allowErased: true` to bring them back on purpose.
   */
  readonly erasedRecordIds?: readonly string[];
}

/** Options for {@link importPortableMemoryBundle}. */
export interface ImportPortableMemoryOptions extends VerifyPortableMemoryOptions {
  /**
   * Keep the source store's ids instead of minting new ones. Needs a store with `importPortableState`
   * (`InMemoryMemoryStore`, `FileMemoryStore`); with any other store the import throws before writing.
   * An id the target already holds also throws, and nothing is written.
   *
   * @default false
   */
  readonly preserveIds?: boolean;
  /**
   * Clock for the import's own log entries, returning an ISO-8601 timestamp. Defaults to
   * `new Date().toISOString()`.
   */
  readonly now?: () => string;
  /**
   * Import records whose ids this store erased (it keeps a tombstone list: `erasedIds()`), and take those ids
   * off the list. Otherwise such an import is refused and nothing is written.
   *
   * @default false
   */
  readonly allowErased?: boolean;
}

/** A store that keeps a tombstone list of erased ids (`FileMemoryStore`). */
interface ErasureLedger {
  erasedIds(): Promise<readonly string[]>;
  recordErasedIds(ids: readonly string[]): Promise<void>;
  forgetErasedIds(ids: readonly string[]): Promise<void>;
  /** Optional: the erased ids among `records`, for a store whose list is kept per organization (`SqliteMemoryStore`). */
  erasedRecordIdsAmong?(records: readonly MemoryRecord[]): Promise<readonly string[]>;
}

function hasErasureLedger(store: MemoryStore): store is MemoryStore & ErasureLedger {
  const candidate = store as Partial<ErasureLedger>;
  return typeof candidate.erasedIds === "function" && typeof candidate.recordErasedIds === "function" && typeof candidate.forgetErasedIds === "function";
}

type TemporalStore = MemoryStore & {
  applyTemporalEnvelope(id: string, envelope: BitemporalEnvelope): Promise<MemoryRecord | undefined>;
};

function canApplyTemporalEnvelope(store: MemoryStore): store is TemporalStore {
  return typeof (store as Partial<TemporalStore>).applyTemporalEnvelope === "function";
}

/**
 * Replay a bundle into a store. FAIL-CLOSED: an unverified bundle is refused outright rather than
 * partially applied, because a half-imported memory is worse than none — it looks complete.
 *
 * A store with `importPortableState` takes the whole bundle in one append: records with their timestamps,
 * blocks, links and the operation log, with new ids (references rewritten) or, with `preserveIds`, the
 * source ids. Any other store gets one `put` per record, which mints new ids and timestamps; its blocks,
 * links and log stay in the bundle (`notCarried`).
 */
export async function importPortableMemoryBundle(
  bundle: unknown,
  store: MemoryStore,
  options: ImportPortableMemoryOptions = {}
): Promise<ImportPortableMemoryResult> {
  const verification = verifyPortableMemoryBundle(bundle, options);
  if (!verification.ok) {
    return { imported: 0, refused: true, verification };
  }
  const typed = bundle as PortableMemoryBundle; refuseNulRecordIds(typed);
  const allowErased = ownAllowErased(options);
  let hit: string[] = [];
  if (hasErasureLedger(store)) {
    // The bundle's own record ids, which are what an erasure named, whether or not the import keeps them.
    const among = (store as Partial<ErasureLedger>).erasedRecordIdsAmong; // a store that lists ids per organization decides on each record's own organization
    const erased = new Set(typeof among === "function" ? await among.call(store, typed.entries.map((entry) => entry.record)) : await store.erasedIds());
    hit = typed.entries.map((entry) => entry.recordId).filter((id) => erased.has(id));
    if (hit.length > 0 && !allowErased) {
      return { imported: 0, refused: true, verification, erasedRecordIds: hit };
    }
  }
  const result = await importVerifiedBundle(typed, verification, store, options);
  if (hit.length > 0 && hasErasureLedger(store) && typeof (store as Partial<ErasureLedger>).erasedRecordIdsAmong !== "function") await store.forgetErasedIds(hit); // explicitly re-added: off the list once written; a store that lists ids per organization writes new ids on import, so its list stays
  const carriedErased = ownField(typed, "erasedIds"); // own only: a polluted prototype's erasedIds lists nothing here
  if (hasErasureLedger(store) && carriedErased !== undefined && carriedErased.length > 0) {
    await store.recordErasedIds(carriedErased); // the bundle's tombstones become this store's
  }
  return result;
}

async function importVerifiedBundle(
  typed: PortableMemoryBundle,
  verification: PortableMemoryVerification,
  store: MemoryStore,
  options: ImportPortableMemoryOptions
): Promise<ImportPortableMemoryResult> {
  if (canImportPortableState(store)) {
    // One atomic append: records, blocks, links and the log, ids preserved or rewritten together.
    const plan = planPortableMemoryImport(typed, {
      preserveIds: options.preserveIds === true,
      now: options.now ?? (() => new Date().toISOString())
    });
    await store.importPortableState(plan.state, { allowErased: ownAllowErased(options) });
    return {
      imported: typed.entries.length,
      refused: false,
      verification,
      idMap: plan.idMap,
      ...(plan.unremappedTemporalRefs.length > 0 ? { unremappedTemporalRefs: plan.unremappedTemporalRefs } : {}),
      carried: { blocks: typed.blocks?.length ?? 0, links: typed.links?.length ?? 0, operations: typed.operations.length }
    };
  }
  if (options.preserveIds === true) {
    throw new Error(
      "preserveIds needs a store with importPortableState (InMemoryMemoryStore or FileMemoryStore); this store " +
        "writes through put(), which mints new ids. Nothing was imported."
    );
  }
  let imported = 0;
  const idMap: Record<string, string> = {};
  for (const entry of typed.entries) {
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = entry.record;
    const saved = await store.put(rest as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
    idMap[entry.record.id] = saved.id;
    imported += 1;
  }
  const unremappedTemporalRefs = await remapTemporalPointers(typed, store, idMap);
  const notCarried = (["blocks", "links", "operations"] as const).filter((part) => (typed[part]?.length ?? 0) > 0);
  return {
    imported,
    refused: false,
    verification,
    idMap,
    ...(unremappedTemporalRefs.length > 0 ? { unremappedTemporalRefs } : {}),
    ...(notCarried.length > 0 ? { notCarried } : {})
  };
}

/**
 * Second pass: the store minted new ids, so rewrite every bi-temporal `supersedes`/`supersededBy` that
 * names a record of the bundle to that record's new id. Returns the source ids it could not rewrite.
 */
async function remapTemporalPointers(
  bundle: PortableMemoryBundle,
  store: MemoryStore,
  idMap: Readonly<Record<string, string>>
): Promise<string[]> {
  const unremapped: string[] = [];
  for (const entry of bundle.entries) {
    if (entry.record.metadata?.[MEMORY_TEMPORAL_METADATA_KEY] === undefined) continue;
    const envelope = readBitemporalEnvelope(entry.record.metadata);
    if (envelope === undefined || (envelope.supersedes === undefined && envelope.supersededBy === undefined)) continue;
    const supersedes = envelope.supersedes === undefined ? undefined : idMap[envelope.supersedes];
    const supersededBy = envelope.supersededBy === undefined ? undefined : idMap[envelope.supersededBy];
    const complete =
      (envelope.supersedes === undefined || supersedes !== undefined) &&
      (envelope.supersededBy === undefined || supersededBy !== undefined);
    const newId = idMap[entry.record.id];
    if (!complete || newId === undefined || !canApplyTemporalEnvelope(store)) {
      unremapped.push(entry.record.id);
      if (newId === undefined || !canApplyTemporalEnvelope(store)) continue;
    }
    await store.applyTemporalEnvelope(newId, {
      ...envelope,
      ...(supersedes !== undefined ? { supersedes } : {}),
      ...(supersededBy !== undefined ? { supersededBy } : {})
    });
  }
  return unremapped;
}

/** Run the probe queries against a store and record what it returned — the exporter's half. */
export async function captureMemoryRecallProbes(
  store: MemoryStore,
  queries: readonly MemoryQuery[]
): Promise<PortableMemoryRecallProbe[]> {
  const probes: PortableMemoryRecallProbe[] = [];
  for (const query of queries) {
    const results = await store.search(query);
    probes.push({ query, expectedRecordIds: results.map((result) => result.record.id) });
  }
  return probes;
}

/** Expected and actual recalled content in rank order, with an exact ordered-content match flag. */
export interface PortableMemoryRecallProbeResult {
  readonly query: MemoryQuery;
  readonly expectedContents: readonly string[];
  readonly actualContents: readonly string[];
  readonly matched: boolean;
}

/** Per-probe recall comparisons; ok is true when every probe matches, including an empty probe set. */
export interface PortableMemoryRecallVerification {
  readonly ok: boolean;
  readonly probes: readonly PortableMemoryRecallProbeResult[];
}

/**
 * Re-run the sealed probes against an importing store — the importer's half.
 *
 * Compared by CONTENT in rank order, not by id: a faithful import mints new record ids, so an
 * id-for-id comparison would fail on a correct migration. What must survive a move is WHAT is
 * recalled and in WHAT ORDER, which is exactly what this checks.
 */
export async function verifyPortableMemoryRecall(
  bundle: PortableMemoryBundle,
  store: MemoryStore
): Promise<PortableMemoryRecallVerification> {
  const contentById = new Map(bundle.entries.map((entry) => [entry.record.id, entry.record.content]));
  const probes: PortableMemoryRecallProbeResult[] = [];
  for (const probe of bundle.manifest.recallProbes) {
    const expectedContents = probe.expectedRecordIds.map((id) => contentById.get(id) ?? `<missing:${id}>`);
    const results = await store.search(probe.query);
    const actualContents = results.map((result) => result.record.content);
    probes.push({
      query: probe.query,
      expectedContents,
      actualContents,
      matched:
        expectedContents.length === actualContents.length &&
        expectedContents.every((content, index) => content === actualContents[index])
    });
  }
  return { ok: probes.every((probe) => probe.matched), probes };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownCopy, ownField } from "./internal/own-fields.js";
/**
 * Whether the caller's options carry `allowErased: true` as a field of their own. A prototype that holds it (a polluted
 * `Object.prototype`, or an `Object.create` base) does not switch the import on, as `restoreSnapshot` reads its own `allowErased`.
 */
function ownAllowErased(options: ImportPortableMemoryOptions): boolean {
  return ownField(ownCopy(options), "allowErased") === true;
}

/** Refuse a bundle with a record id or an erased id that holds U+0000 (a store's id text ends there). The error names no id and no text after the NUL. */
function refuseNulRecordIds(typed: PortableMemoryBundle): void {
  if (typed.entries.some((entry) => entry.recordId.includes("\u0000") || entry.record.id.includes("\u0000")) || (ownField(typed, "erasedIds") ?? []).some((id) => id.includes("\u0000"))) {
    throw new TypeError("importPortableMemoryBundle refused: a record id holds U+0000, which a record id cannot hold; nothing was imported.");
  }
}
import { jsonFaultPlace } from "./json-fault.js";
