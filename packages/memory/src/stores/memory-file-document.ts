/**
 * Parsing a `FileMemoryStore` document: which entries load, which do not and why, and when the file is
 * not a memory document at all.
 *
 * The entry predicates live with the types in `memory.ts`; they are passed in so this module stays a
 * pure function of the parsed JSON and the two store paths (`load()` and the merge read) share it.
 */
import type { JsonValue } from "../types.js";
import { MemoryDocumentFormatError } from "./memory-store-guards.js";

/** The four lists a memory document holds. */
export type MemoryFileDocumentList = "records" | "blocks" | "links" | "operations";

/** One entry a `FileMemoryStore` could not load. It stays in the file; it is only left out of reads. */
export interface MemoryFileUnreadableEntry {
  /** The list the entry is in. */
  readonly list: MemoryFileDocumentList;
  /** Its position in that list in the file as read. */
  readonly index: number;
  /** Its `id`, when it has a string one. */
  readonly id?: string;
  /** Why it was not loaded. */
  readonly reason: string;
}

/** What the last read of a `FileMemoryStore`'s file left out. Returned by `FileMemoryStore.loadReport()`. */
export interface MemoryFileLoadReport {
  /** The store's file. */
  readonly path: string;
  /** Every entry the store could not load, in file order. Empty when everything loaded. */
  readonly unreadable: readonly MemoryFileUnreadableEntry[]; /** The loaded records whose scope or a tenant id is not a primitive (S4c round 2): owned by no one, kept as they are; `omega memory repair-tenant-ids` repairs them. Absent when there are none. */ readonly heldTenantIds?: readonly MemoryHeldTenantIdRecord[];
}

/** Checks one entry: returns `undefined` when it loads, or the reason it does not. */
export type MemoryFileEntryCheck = (value: unknown) => string | undefined;

export interface ParsedMemoryFileDocument<R, B, L, O> {
  readonly records: readonly R[];
  readonly blocks: readonly B[];
  readonly links: readonly L[];
  readonly operations: readonly O[];
  readonly unreadable: readonly MemoryFileUnreadableEntry[];
  /** The unreadable entries themselves, verbatim, per list, so a rewrite can keep them. */
  readonly preserved: Readonly<Record<MemoryFileDocumentList, readonly JsonValue[]>>;
}

const MEMORY_DOCUMENT_KEYS = ["version", "records", "blocks", "links", "operations"] as const;

/**
 * Split a parsed document into loadable entries and unreadable ones.
 *
 * Throws {@link MemoryDocumentFormatError} when the value is not a memory document: a bare JSON value,
 * an object with none of the memory keys (other than `{}`), or a non-empty array with no memory record
 * in it. A store that read such a file as empty would replace it on its next write.
 */
export function parseMemoryFileDocument<R, B, L, O>(
  raw: unknown,
  checks: Readonly<Record<MemoryFileDocumentList, MemoryFileEntryCheck>>,
  filePath?: string
): ParsedMemoryFileDocument<R, B, L, O> {
  const where = filePath === undefined ? "The file" : `${filePath}`;
  let lists: Partial<Record<MemoryFileDocumentList, unknown>>;
  if (Array.isArray(raw)) {
    // The legacy layout: a bare array of records.
    if (raw.length > 0 && raw.every((entry) => checks.records(entry) !== undefined)) {
      throw new MemoryDocumentFormatError(
        `${where} holds a JSON array with no memory record in it; refusing to treat it as a memory store and replace it.`,
        filePath
      );
    }
    lists = { records: raw };
  } else if (raw !== null && typeof raw === "object") {
    const keys = Object.keys(raw);
    if (keys.length > 0 && !MEMORY_DOCUMENT_KEYS.some((key) => key in raw)) {
      throw new MemoryDocumentFormatError(
        `${where} is a JSON object with none of the memory document keys (${MEMORY_DOCUMENT_KEYS.join(", ")}); ` +
          "refusing to treat it as a memory store and replace it.",
        filePath
      );
    }
    lists = raw as Partial<Record<MemoryFileDocumentList, unknown>>;
  } else {
    throw new MemoryDocumentFormatError(
      `${where} holds a JSON ${raw === null ? "null" : typeof raw}, not a memory document; refusing to replace it.`,
      filePath
    );
  }

  const unreadable: MemoryFileUnreadableEntry[] = [];
  const preserved: Record<MemoryFileDocumentList, JsonValue[]> = { records: [], blocks: [], links: [], operations: [] };
  const split = <T>(list: MemoryFileDocumentList): T[] => {
    const entries = lists[list];
    if (!Array.isArray(entries)) {
      if (Object.hasOwn(lists, list)) {
        throw new MemoryDocumentFormatError(
          `${where} has a non-array ${list} collection; refusing to treat it as empty and replace it.`,
          filePath, "damaged"
        );
      }
      return [];
    }
    const loaded: T[] = [];
    entries.forEach((entry: unknown, index) => {
      const reason = checks[list](entry);
      if (reason === undefined) {
        loaded.push(entry as T);
        return;
      }
      const id = entry !== null && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined;
      unreadable.push({ list, index, ...(typeof id === "string" ? { id } : {}), reason });
      preserved[list].push(entry as JsonValue);
    });
    return loaded;
  };
  return {
    records: split<R>("records"),
    blocks: split<B>("blocks"),
    links: split<L>("links"),
    operations: split<O>("operations"),
    unreadable,
    preserved
  };
}

// S4c round 2. At the end, so that no line above moves (the docs cite this file by line number).
import type { MemoryHeldTenantIdRecord } from "./memory-held-tenant-ids.js";

// The opt-in journal (memory-file-journal.ts). Declared last so the lines above keep their numbers (docs cite them).
/** What the last read of a `FileMemoryStore`'s file left out: the journals it does not replay. */
export interface MemoryFileLoadReport {
  /**
   * The journals beside the document that the store does not replay: the journal itself when its lines were written over another version of
   * the document (an older release rewrote it), and each such journal moved aside (`<file>.journal.stale-<hex>`). Their entries are not in
   * the store; an erase check still scans them. Absent when there are none.
   */
  readonly staleJournals?: readonly string[];
}
