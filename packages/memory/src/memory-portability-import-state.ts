/**
 * From a verified portable bundle to the state a store appends with `importPortableState`.
 *
 * Split from `memory-portability-transfer.ts`, which decides WHETHER and HOW to import; this module only
 * builds WHAT is appended, and is pure.
 *
 * - `preserveIds: true` takes the bundle's records, blocks, links and operation log as they are.
 * - Otherwise every record, block, link and operation gets a new id (same prefix), and every value that
 *   is exactly one of the old ids is rewritten to its new id: bi-temporal `supersedes`/`supersededBy`,
 *   link ends, an operation's `memoryId`/`blockId`/`linkId`, ids inside an operation's `before`/`after`
 *   and inside metadata (for example `sourceRecordIds`). Text under a `content` key is never rewritten,
 *   and an id that names something outside the bundle is left as it is.
 *
 * Either way the import writes into the log one entry of its own per imported record, block and link
 * (`record.put`, `block.create`, `link.create`, metadata `portableImport`), so the move itself is
 * recorded next to the history it carried.
 */

import { createId } from "./internal/id.js";
import type { PortableMemoryBundle } from "./memory-portability.js";
import type { MemoryOperation, MemoryOperationKind } from "./stores/memory.js";
import type { MemoryPortableState } from "./stores/memory-portable-state.js";
import { MEMORY_TEMPORAL_METADATA_KEY, readBitemporalEnvelope } from "./temporal/index.js";
import type { JsonObject } from "./types.js";

/** What `planPortableMemoryImport` hands the store, and what the import reports back. */
export interface PortableMemoryImportPlan {
  readonly state: MemoryPortableState;
  /** Source id to target id for every record, block and link. The identity when ids are preserved. */
  readonly idMap: Readonly<Record<string, string>>;
  /** Source record ids whose `supersedes`/`supersededBy` names a record outside the bundle (kept as is). */
  readonly unremappedTemporalRefs: readonly string[];
}

/** Options for {@link planPortableMemoryImport}. */
export interface PlanPortableMemoryImportOptions {
  readonly preserveIds: boolean;
  /** Clock for the import's own log entries. */
  readonly now: () => string;
}

/** Build the state to append for a bundle that has already been verified. */
export function planPortableMemoryImport(
  bundle: PortableMemoryBundle,
  options: PlanPortableMemoryImportOptions
): PortableMemoryImportPlan {
  const records = bundle.entries.map((entry) => entry.record);
  const blocks = bundle.blocks ?? [];
  const links = bundle.links ?? [];
  const rewrite = new Map<string, string>();
  const idMap: Record<string, string> = {};
  for (const item of [...records, ...blocks, ...links]) {
    const target = options.preserveIds ? item.id : freshId(item.id);
    rewrite.set(item.id, target);
    idMap[item.id] = target;
  }
  if (!options.preserveIds) {
    for (const operation of bundle.operations) rewrite.set(operation.id, freshId(operation.id));
  }
  const carry = <T>(value: T): T => (options.preserveIds ? value : (rewriteIds(value, rewrite) as T));
  const state: MemoryPortableState = {
    records: records.map(carry),
    blocks: blocks.map(carry),
    links: links.map(carry),
    operations: bundle.operations.map(carry)
  };
  const importedAt = options.now();
  const provenance = (sourceId: string): JsonObject => ({
    portableImport: {
      bundleHash: bundle.seal.bundleHash,
      exporterId: bundle.manifest.exporterId,
      exportedAt: bundle.manifest.exportedAt,
      sourceId,
      preservedIds: options.preserveIds
    }
  });
  const entry = (kind: MemoryOperationKind, key: "memoryId" | "blockId" | "linkId", item: { readonly id: string }, sourceId: string): MemoryOperation => ({
    id: createId("memop"),
    kind,
    createdAt: importedAt,
    [key]: item.id,
    after: JSON.parse(JSON.stringify(item)) as JsonObject,
    metadata: provenance(sourceId)
  });
  const importEntries = [
    ...state.records.map((record, index) => entry("record.put", "memoryId", record, records[index]!.id)),
    ...state.blocks.map((block, index) => entry("block.create", "blockId", block, blocks[index]!.id)),
    ...state.links.map((link, index) => entry("link.create", "linkId", link, links[index]!.id))
  ];
  return {
    state: { ...state, operations: [...state.operations, ...importEntries] },
    idMap,
    unremappedTemporalRefs: temporalRefsOutside(bundle, idMap)
  };
}

/** A new id with the old one's prefix (`mem_…`, `memblock_…`, `memlink_…`, `memop_…`). */
function freshId(oldId: string): string {
  const separator = oldId.indexOf("_");
  return createId(separator > 0 ? oldId.slice(0, separator) : "mem");
}

/** Replace every string (value or key) that is exactly an old id; leave `content` subtrees alone. */
function rewriteIds(value: unknown, rewrite: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return rewrite.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => rewriteIds(item, rewrite));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      rewrite.get(key) ?? key,
      key === "content" ? item : rewriteIds(item, rewrite)
    ])
  );
}

function temporalRefsOutside(bundle: PortableMemoryBundle, idMap: Readonly<Record<string, string>>): string[] {
  const outside: string[] = [];
  for (const entry of bundle.entries) {
    if (entry.record.metadata?.[MEMORY_TEMPORAL_METADATA_KEY] === undefined) continue;
    const envelope = readBitemporalEnvelope(entry.record.metadata);
    const pointers = [envelope?.supersedes, envelope?.supersededBy].filter((id): id is string => id !== undefined);
    if (pointers.some((id) => idMap[id] === undefined)) outside.push(entry.record.id);
  }
  return outside;
}
