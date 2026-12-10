/**
 * The append-only seam a portable-memory import writes through (`importPortableMemoryBundle`).
 *
 * `put()` always mints a new id and writes its own `record.put`, so a store reached only through
 * `put()` cannot take records with their ids, nor their blocks, links and operation log. A store with
 * `importPortableState` can: it appends the whole state at once, after validating every value and
 * refusing any id it already holds, so a refused import leaves the store exactly as it was. Nothing is
 * replaced; existing records, blocks, links and operations stay.
 */
import {
  assertPersistableMemoryBlock,
  assertPersistableMemoryLink,
  assertPersistableMemoryRecord,
  isMemoryOperation,
  type MemoryBlock,
  type MemoryLink,
  type MemoryOperation
} from "./memory.js";
import type { MemoryRecord } from "../types.js";

/** Records, blocks, links and operation-log entries to append to a store. */
export interface MemoryPortableState {
  readonly records: readonly MemoryRecord[];
  readonly blocks: readonly MemoryBlock[];
  readonly links: readonly MemoryLink[];
  readonly operations: readonly MemoryOperation[];
  /** Ids the exporting store had erased; the importing store adds them to its own tombstone list. */
  readonly erasedIds?: readonly string[];
}

/** A store that can append a portable state with its ids. `InMemoryMemoryStore` and `FileMemoryStore` can. */
export interface MemoryPortableStateImporter {
  /**
   * Append `state` as it is, ids included, in one step. Throws, and changes nothing, when a value is
   * invalid or an id is already in the store (or twice in `state`).
   */
  importPortableState(state: MemoryPortableState, options?: { readonly allowErased?: boolean }): Promise<void>;
}

/** True when `store` offers {@link MemoryPortableStateImporter.importPortableState}. */
export function canImportPortableState(store: unknown): store is MemoryPortableStateImporter {
  return (
    typeof store === "object" &&
    store !== null &&
    typeof (store as Partial<MemoryPortableStateImporter>).importPortableState === "function"
  );
}

/**
 * Validate `incoming` against the ids a store already holds and return a private copy to append.
 * Throws before anything is written: on an invalid record, block, link or operation, and on any id
 * collision (records, blocks, links and operations are checked against one set of ids).
 */
export function preparePortableMemoryState(current: MemoryPortableState, incoming: MemoryPortableState): MemoryPortableState {
  const state = structuredClone({
    records: portable(incoming.records, "record"), // S4c: each record's id, scope and tenant ids through the one boundary, before the copy
    blocks: portable(incoming.blocks, "block"), // S4c repair: each block's id, scope, owner, workspace and agents too
    links: portable(incoming.links, "link"), // S4c round 2: each link's id and the record or block ids it joins too
    operations: portable(incoming.operations, "operation") // and each log entry's id, record, block, link and actor ids
  });
  for (const record of state.records) assertPersistableMemoryRecord(record); stripTombstoneAuditMarks(state.operations); // an imported entry is judged as an ordinary one, whatever mark it carries
  for (const block of state.blocks) assertPersistableMemoryBlock(block);
  for (const link of state.links) assertPersistableMemoryLink(link);
  for (const operation of state.operations) {
    if (!isMemoryOperation(operation)) {
      throw new Error(`Invalid portable memory operation ${String((operation as { id?: unknown }).id)}; nothing was imported.`);
    }
  }
  const ids = new Set([...current.records, ...current.blocks, ...current.links, ...current.operations].map((item) => item.id));
  for (const item of [...state.records, ...state.blocks, ...state.links, ...state.operations]) {
    if (ids.has(item.id)) {
      throw new Error(`Portable memory id collision: ${item.id} is already in the store; nothing was imported.`);
    }
    ids.add(item.id);
  }
  return state;
}

/** The maps a record store keeps, which {@link appendPortableMemoryState} appends to. */
export interface MemoryPortableStateMaps {
  readonly records: Map<string, MemoryRecord>;
  readonly blocks: Map<string, MemoryBlock>;
  readonly links: Map<string, MemoryLink>;
  readonly operations: MemoryOperation[];
}

/**
 * Validate `incoming` against what `maps` hold ({@link preparePortableMemoryState}) and append it. Throws,
 * changing nothing, on an invalid value or an id collision. Returns what was appended.
 */
export function appendPortableMemoryState(maps: MemoryPortableStateMaps, incoming: MemoryPortableState): MemoryPortableState {
  const current = {
    records: [...maps.records.values()],
    blocks: [...maps.blocks.values()],
    links: [...maps.links.values()],
    operations: maps.operations
  };
  const state = preparePortableMemoryState(current, incoming);
  for (const record of state.records) maps.records.set(record.id, record);
  for (const block of state.blocks) maps.blocks.set(block.id, block);
  for (const link of state.links) maps.links.set(link.id, link);
  maps.operations.push(...state.operations);
  return state;
}

/**
 * The records (or blocks, links or log entries) a portable import appends, each copied once, a record's `id`, `scope` and five
 * tenant ids (a block's `id`, `scope`, `ownerId`, `workspaceId` and `agentIds`; a link's `id`, `sourceId` and `targetId`; a log
 * entry's `id`, `memoryId`, `blockId`, `linkId` and actor ids; a record's metadata id positions too, since the S4c polish) through
 * the one boundary (`memoryAdministratorChecked`, S4c), or the boundary's `TypeError` for the first that is not a primitive, before
 * the structured copy runs, so such a value is refused as it is everywhere, not by the copy (a function) or the record, block,
 * link or operation check. A log entry whose actor id is a primitive but not a string is refused after the copy, by
 * `isMemoryOperation` ("Invalid portable memory operation <id>; nothing was imported.").
 */
function portable<T>(items: readonly T[], kind: "record" | "block" | "link" | "operation"): T[] {
  const checked = memoryAdministratorChecked(items, "importPortableState", kind);
  if ("items" in checked) return checked.items;
  throw checked.error;
}

import { stripTombstoneAuditMarks } from "./memory-audit-erasure.js";
// At the end, so that no line above moves (the docs cite this file by line number); imports are hoisted either way.
import { memoryAdministratorChecked } from "./memory-administrator-records.js";
