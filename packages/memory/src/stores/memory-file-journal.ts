/**
 * The opt-in append-only journal of a `FileMemoryStore` (the `journal` store option).
 *
 * Without it every write of the store rebuilds, seals and replaces the whole document. With it, a write that only adds (new records,
 * blocks and links, and new operation-log entries at the end of the log) appends one line to `<store>.journal` instead, and the
 * document is rewritten only when the journal reaches its limits, or when any other write happens (an erase, a restore, an update,
 * a trim). That rewrite takes the journal's entries into the document and empties the journal under the same lock.
 *
 * READING IS NOT OPT-IN. Every `FileMemoryStore` of this release reads the journal beside its document, folds it in on its next
 * whole rewrite and scans it on an erase check, whether or not it writes one. Otherwise a store opened without the option (another
 * command, another chat) would miss the journaled writes and drop them on its next rewrite.
 *
 * FORMAT. One JSON line per write, mode 0600. Every line is bound to the document version it builds on (`base`), and numbered from 1
 * (`seq`) with no gaps:
 *
 * - a sealed store writes `{"v":1,"seq":n,"base":"<hex>","doc":"<hex>","iv","tag","data"}`: AES-256-GCM under the store's data key,
 *   with the associated data `omega-memory-journal/v1 \0 doc \0 base \0 seq`. `doc` is the document's identity (the envelope's
 *   `documentId`) and `base` the hex of the document envelope's GCM tag. The data key may be shared by every store of an Omega home,
 *   so the identity and the base keep a line from being moved into another store, reordered, or replayed over another version;
 * - a clear store (`encryption: false`) writes `{"v":1,"seq":n,"base":"<sha256 of the document's bytes>","entry":{...}}`.
 *
 * An entry is the whole change of one write: its new records, blocks, links and operation-log entries, with the organization
 * stamps and restore marks of those log entries (the document keeps them under `loggedEntryOrgs` and `restoreCarriedEntryIds`).
 *
 * A reader takes the longest valid prefix: lines on the current base, numbered 1..n, each of which opens. It stops at the first line
 * that does not; what follows (a line torn by a crash during an append) is cut by the next append and emptied by the next rewrite.
 * Replay skips any id the document already holds.
 *
 * A journal whose lines are on another base is one of two things. Lines the document lists under `journalFolded` were taken in by
 * the rewrite that published it, which crashed before it could empty the journal: the next write empties it. Any other lines were
 * written before another writer (an older release, which does not read the journal) replaced the document. They are never replayed
 * over a document that may have been restored or erased since, and never deleted: the next write moves the file aside to
 * `<store>.journal.stale-<hex>` (0600), `loadReport()` lists it, and an erase check scans it.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, renameSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { isSealedMemoryFile } from "./memory-file-encryption.js";
import { readStoreFileBytesNoFollowSync, readStoreFileDescriptor } from "../store-file-read.js";
import { HeldStoreDirectory, refuseLinkedStorePath } from "../store-file-write.js";
import { ownField } from "../internal/own-fields.js";

/** The journal's name beside the document. */
export const MEMORY_FILE_JOURNAL_SUFFIX = ".journal";
/** The name a journal written over another document version is moved to: `<store>.journal.stale-<hex>`. */
export const MEMORY_FILE_STALE_JOURNAL_INFIX = ".journal.stale-";
/** The document key that lists the journal a rewrite took in (`{ base, doc, seq }`). Absent unless that rewrite took in a journal. */
export const MEMORY_FILE_JOURNAL_FOLDED_KEY = "journalFolded";
/** A store rewrites its document once the journal holds this many entries. */
export const MEMORY_FILE_JOURNAL_DEFAULT_MAX_ENTRIES = 256;
/** A store rewrites its document once the journal would grow past this many bytes. */
export const MEMORY_FILE_JOURNAL_DEFAULT_MAX_BYTES = 1024 * 1024;

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const AAD_LABEL = "omega-memory-journal/v1";
const NEWLINE = 0x0a;
const ENTRY_LISTS = ["records", "blocks", "links", "operations"] as const;
const LOGGED_ORGS_KEY = "loggedEntryOrgs";
const RESTORE_CARRIED_KEY = "restoreCarriedEntryIds";

/** `FileMemoryStoreOptions.journal` as an object: when the store rewrites the whole document instead of appending. */
export interface FileMemoryJournalOptions {
  /** Rewrite the document on the write that would make the journal hold more entries than this. @default 256 */
  readonly maxEntries?: number;
  /** Rewrite the document on the write that would make the journal larger than this many bytes. @default 1048576 */
  readonly maxBytes?: number;
}

/** The limits of a store that writes a journal. */
export interface MemoryJournalLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
}

/** The limits the option asks for, or `undefined` when the store does not write a journal (the default). Read as own data only. */
export function memoryJournalLimits(option: unknown): MemoryJournalLimits | undefined {
  if (option === true)
    return {
      maxEntries: MEMORY_FILE_JOURNAL_DEFAULT_MAX_ENTRIES,
      maxBytes: MEMORY_FILE_JOURNAL_DEFAULT_MAX_BYTES,
    };
  if (option === null || typeof option !== "object" || Array.isArray(option)) return undefined;
  const entries = ownDataNumber(option, "maxEntries"),
    bytes = ownDataNumber(option, "maxBytes");
  return {
    maxEntries:
      entries !== undefined && Number.isSafeInteger(entries) && entries >= 1
        ? entries
        : MEMORY_FILE_JOURNAL_DEFAULT_MAX_ENTRIES,
    maxBytes:
      bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 1
        ? bytes
        : MEMORY_FILE_JOURNAL_DEFAULT_MAX_BYTES,
  };
}

function ownDataNumber(value: object, key: string): number | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor && typeof descriptor.value === "number"
    ? descriptor.value
    : undefined;
}

/** The journal beside the document at `filePath`. */
export function memoryFileJournalPath(filePath: string): string {
  return `${filePath}${MEMORY_FILE_JOURNAL_SUFFIX}`;
}

/** What a journal line is bound to: one version of the document. */
export interface MemoryJournalBase {
  /** The hex of the sealed envelope's GCM tag, or the sha256 of a clear document's bytes. */
  readonly base: string;
  /** The sealed document's identity (its `documentId`), `""` for a clear document or a sealed one without one. */
  readonly doc: string;
  /** Whether the document is a sealed envelope. */
  readonly sealed: boolean;
}

const SEALED_PREFIX = '{"omegaMemoryEncrypted":';

/** The version of the document `text` (as read from disk) that a journal line must name; `undefined` for an empty document, which no line can build on. */
export function memoryJournalBaseOf(text: string): MemoryJournalBase | undefined {
  if (text.trim() === "") return undefined;
  const sealed =
    text.startsWith(SEALED_PREFIX) ||
    (text.slice(0, 64).includes("omegaMemoryEncrypted") && isSealedMemoryFile(text));
  if (!sealed)
    return {
      base: createHash("sha256").update(text, "utf8").digest("hex"),
      doc: "",
      sealed: false,
    };
  const fields = sealedEnvelopeFields(text);
  if (fields === undefined) return undefined;
  const tag = Buffer.from(fields.tag, "base64");
  if (tag.length !== TAG_BYTES) return undefined;
  return {
    base: tag.toString("hex"),
    doc:
      typeof fields.documentId === "string" && /^[0-9a-f]{32}$/.test(fields.documentId)
        ? fields.documentId
        : "",
    sealed: true,
  };
}

/** The envelope's `tag` and `documentId` without parsing the (large) `data` field when the envelope has the layout `seal` writes. */
function sealedEnvelopeFields(
  text: string,
): { readonly tag: string; readonly documentId?: unknown } | undefined {
  try {
    const dataAt = text.indexOf(',"data":"');
    if (dataAt > 0 && dataAt < 1024) {
      const head = JSON.parse(`${text.slice(0, dataAt)}}`) as Record<string, unknown>;
      const dataEnd = text.indexOf('"', dataAt + 9);
      const rest = dataEnd < 0 ? "" : text.slice(dataEnd + 1).trim();
      const tail =
        rest === "}" || rest === ""
          ? {}
          : (JSON.parse(`{${rest.slice(1)}`) as Record<string, unknown>);
      if (typeof head.tag === "string") return { tag: head.tag, documentId: tail.documentId };
    }
    const whole = JSON.parse(text) as Record<string, unknown>;
    return typeof whole.tag === "string"
      ? { tag: whole.tag, documentId: whole.documentId }
      : undefined;
  } catch {
    return undefined;
  }
}

function aad(doc: string, base: string, seq: number): Buffer {
  return Buffer.from(`${AAD_LABEL}\0${doc}\0${base}\0${seq}`, "utf8");
}

/** The line that journals `entryJson` (an entry's clear JSON) as entry `seq` over `base`: sealed with `key` for a sealed document, clear otherwise. */
export function memoryJournalLine(
  base: MemoryJournalBase,
  seq: number,
  entryJson: string,
  key: Buffer | undefined,
): string {
  if (!base.sealed) return `{"v":1,"seq":${seq},"base":"${base.base}","entry":${entryJson}}\n`;
  if (key === undefined)
    throw new Error("A sealed memory journal line needs the store's data key.");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(base.doc, base.base, seq));
  const data = Buffer.concat([cipher.update(entryJson, "utf8"), cipher.final()]);
  return `{"v":1,"seq":${seq},"base":"${base.base}","doc":"${base.doc}","iv":"${iv.toString("base64")}","tag":"${cipher.getAuthTag().toString("base64")}","data":"${data.toString("base64")}"}\n`;
}

/** One journaled write: the new entries of the four document lists, and the stamps of its new log entries. */
export interface MemoryJournalEntry {
  readonly records: readonly unknown[];
  readonly blocks: readonly unknown[];
  readonly links: readonly unknown[];
  readonly operations: readonly unknown[];
  readonly loggedEntryOrgs?: Readonly<Record<string, unknown>>;
  readonly restoreCarriedEntryIds?: readonly unknown[];
}

/** One complete line as parsed: `undefined` fields when the line does not have them. */
interface ParsedLine {
  readonly v: unknown;
  readonly seq: unknown;
  readonly base: unknown;
  readonly doc: unknown;
  readonly value: Record<string, unknown>;
}

function parseLine(bytes: Buffer): ParsedLine | undefined {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    return {
      v: ownField(value, "v"),
      seq: ownField(value, "seq"),
      base: ownField(value, "base"),
      doc: ownField(value, "doc"),
      value: value as Record<string, unknown>,
    };
  } catch {
    return undefined;
  }
}

/** The entry a line holds, opened with `key` and the base and identity the line names; `undefined` when it does not open or is not an entry. */
function openLine(
  line: ParsedLine,
  sealed: boolean,
  key: Buffer | undefined,
): MemoryJournalEntry | undefined {
  if (
    line.v !== 1 ||
    typeof line.seq !== "number" ||
    !Number.isSafeInteger(line.seq) ||
    line.seq < 1 ||
    typeof line.base !== "string"
  )
    return undefined;
  let entry: unknown;
  if (!sealed) {
    if (Object.hasOwn(line.value, "data")) return undefined;
    entry = ownField(line.value, "entry");
  } else {
    const iv = ownField(line.value, "iv"),
      tag = ownField(line.value, "tag"),
      data = ownField(line.value, "data");
    if (
      key === undefined ||
      typeof line.doc !== "string" ||
      typeof iv !== "string" ||
      typeof tag !== "string" ||
      typeof data !== "string"
    )
      return undefined;
    try {
      const ivBytes = Buffer.from(iv, "base64"),
        tagBytes = Buffer.from(tag, "base64");
      if (ivBytes.length !== IV_BYTES || tagBytes.length !== TAG_BYTES) return undefined;
      const decipher = createDecipheriv(ALGORITHM, key, ivBytes, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(line.doc, line.base, line.seq));
      decipher.setAuthTag(tagBytes);
      entry = JSON.parse(
        Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString(
          "utf8",
        ),
      );
    } catch {
      return undefined;
    }
  }
  return asEntry(entry);
}

function asEntry(value: unknown): MemoryJournalEntry | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const lists: Partial<Record<(typeof ENTRY_LISTS)[number], readonly unknown[]>> = {};
  for (const list of ENTRY_LISTS) {
    const items = ownField(value, list);
    if (items === undefined) continue;
    if (!Array.isArray(items)) return undefined;
    lists[list] = items;
  }
  const orgs = ownField(value, LOGGED_ORGS_KEY),
    carried = ownField(value, RESTORE_CARRIED_KEY);
  return {
    records: lists.records ?? [],
    blocks: lists.blocks ?? [],
    links: lists.links ?? [],
    operations: lists.operations ?? [],
    ...(orgs !== null && typeof orgs === "object" && !Array.isArray(orgs)
      ? { loggedEntryOrgs: orgs as Record<string, unknown> }
      : {}),
    ...(Array.isArray(carried) ? { restoreCarriedEntryIds: carried } : {}),
  };
}

/** What a read of a journal found, against one document version. */
export interface MemoryJournalRead {
  /**
   * - `empty`: no complete line (no file, an empty one, or only a torn line);
   * - `current`: lines on this document's version: `entries` is their valid prefix;
   * - `folded`: lines the document lists as taken in (`journalFolded`): the next write empties the journal;
   * - `stale`: lines on another version that the document does not list: never replayed; the next write moves the file aside.
   */
  readonly state: "empty" | "current" | "folded" | "stale";
  /** The valid prefix (`current` only), in order. */
  readonly entries: readonly MemoryJournalEntry[];
  /** The number of the last valid entry; 0 when there is none. */
  readonly seq: number;
  /** The byte length of the valid prefix; the next append writes there (anything after it is cut first). */
  readonly validBytes: number;
  /** The byte length of the journal as read. */
  readonly totalBytes: number;
  /** The bytes of the valid prefix, as latin1 (one character per byte). */
  readonly validText: string;
  /** For `stale`: 8 hex digits for the name the file is moved to. */
  readonly staleTag?: string;
}

/** The read of a missing or empty journal. */
export const EMPTY_MEMORY_JOURNAL_READ: MemoryJournalRead = Object.freeze({
  state: "empty",
  entries: [],
  seq: 0,
  validBytes: 0,
  totalBytes: 0,
  validText: "",
});

/** The `journalFolded` value of a parsed document, when it has a well-formed one. */
export interface MemoryJournalFolded {
  readonly base: string;
  readonly doc: string;
  readonly seq: number;
}

/** The journal a document lists as taken in (`journalFolded`), or `undefined`. */
export function memoryJournalFoldedOf(raw: unknown): MemoryJournalFolded | undefined {
  const folded =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? ownField(raw, MEMORY_FILE_JOURNAL_FOLDED_KEY)
      : undefined;
  if (folded === null || typeof folded !== "object" || Array.isArray(folded)) return undefined;
  const base = ownField(folded, "base"),
    doc = ownField(folded, "doc"),
    seq = ownField(folded, "seq");
  return typeof base === "string" &&
    typeof doc === "string" &&
    typeof seq === "number" &&
    Number.isSafeInteger(seq) &&
    seq >= 1
    ? { base, doc, seq }
    : undefined;
}

/**
 * Read `journal` (the file's bytes) against the document version `base` (`undefined`: no document) whose parsed value is `raw`.
 * `key` opens sealed lines.
 */
export function readMemoryJournal(
  journal: Buffer,
  base: MemoryJournalBase | undefined,
  raw: unknown,
  key: Buffer | undefined,
): MemoryJournalRead {
  if (journal.length === 0) return EMPTY_MEMORY_JOURNAL_READ;
  const lines = completeLines(journal);
  if (lines.length === 0) return { ...EMPTY_MEMORY_JOURNAL_READ, totalBytes: journal.length };
  const first = parseLine(lines[0]!.bytes);
  if (first === undefined)
    return { ...EMPTY_MEMORY_JOURNAL_READ, state: "current", totalBytes: journal.length }; // a torn or damaged first line: nothing to replay; the next append cuts it
  const onThisBase =
    base !== undefined &&
    first.v === 1 &&
    first.base === base.base &&
    (!base.sealed || first.doc === base.doc);
  if (!onThisBase) {
    const folded = memoryJournalFoldedOf(raw);
    const listed =
      folded !== undefined &&
      lines.every((line, index) => {
        const parsed = index === 0 ? first : parseLine(line.bytes);
        return (
          parsed !== undefined &&
          parsed.base === folded.base &&
          (parsed.doc === undefined ? folded.doc === "" : parsed.doc === folded.doc) &&
          parsed.seq === index + 1 &&
          index + 1 <= folded.seq
        );
      });
    const tag =
      typeof first.base === "string" && /^[0-9a-f]{8}/.test(first.base)
        ? first.base.slice(0, 8)
        : createHash("sha256").update(journal).digest("hex").slice(0, 8);
    return {
      ...EMPTY_MEMORY_JOURNAL_READ,
      state: listed ? "folded" : "stale",
      totalBytes: journal.length,
      ...(listed ? {} : { staleTag: tag }),
    };
  }
  const entries: MemoryJournalEntry[] = [];
  let validBytes = 0;
  for (const [index, line] of lines.entries()) {
    const parsed = index === 0 ? first : parseLine(line.bytes);
    if (
      parsed === undefined ||
      parsed.seq !== index + 1 ||
      parsed.base !== base.base ||
      (base.sealed && parsed.doc !== base.doc)
    )
      break;
    const entry = openLine(parsed, base.sealed, key);
    if (entry === undefined) break;
    entries.push(entry);
    validBytes = line.end;
  }
  return {
    state: "current",
    entries,
    seq: entries.length,
    validBytes,
    totalBytes: journal.length,
    validText: journal.subarray(0, validBytes).toString("latin1"),
  };
}

/** The newline-terminated lines of `journal`, with the byte offset after each newline. A final fragment without a newline is not a line. */
function completeLines(journal: Buffer): Array<{ readonly bytes: Buffer; readonly end: number }> {
  const lines: Array<{ readonly bytes: Buffer; readonly end: number }> = [];
  let start = 0;
  for (;;) {
    const at = journal.indexOf(NEWLINE, start);
    if (at < 0) return lines;
    lines.push({ bytes: journal.subarray(start, at), end: at + 1 });
    start = at + 1;
  }
}

/**
 * `raw` (a parsed document) with `entries` folded in: each new id of a list is appended to it (an id the document or an earlier
 * entry holds is skipped), and the stamps and restore marks of the appended log entries join the document's. `raw` is not changed.
 * A value that is not a document object is returned as it is.
 */
export function foldMemoryJournal(raw: unknown, entries: readonly MemoryJournalEntry[]): unknown {
  if (entries.length === 0 || raw === null || typeof raw !== "object" || Array.isArray(raw))
    return raw;
  const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const added = new Set<string>();
  for (const list of ENTRY_LISTS) {
    const held = ownField(raw, list);
    if (held !== undefined && !Array.isArray(held)) return raw; // a damaged list stays damaged: the reader refuses the document as it is
    const items: unknown[] = Array.isArray(held) ? [...held] : [];
    const ids = new Set<string>();
    for (const item of items) {
      const id = idOf(item);
      if (id !== undefined) ids.add(id);
    }
    let grew = false;
    for (const entry of entries) {
      for (const item of entry[list]) {
        const id = idOf(item);
        if (id === undefined || ids.has(id)) continue;
        ids.add(id);
        items.push(item);
        grew = true;
        if (list === "operations") added.add(id);
      }
    }
    if (grew) out[list] = items;
  }
  const orgs = ownField(raw, LOGGED_ORGS_KEY),
    carried = ownField(raw, RESTORE_CARRIED_KEY);
  if (orgs === undefined || (orgs !== null && typeof orgs === "object" && !Array.isArray(orgs))) {
    const stamps: Record<string, unknown> = { ...((orgs ?? {}) as Record<string, unknown>) };
    let any = false;
    for (const entry of entries)
      for (const [id, org] of Object.entries(entry.loggedEntryOrgs ?? {})) {
        if (!added.has(id) || id === "__proto__") continue;
        stamps[id] = org;
        any = true;
      }
    if (any) out[LOGGED_ORGS_KEY] = stamps;
  }
  if (carried === undefined || Array.isArray(carried)) {
    const ids: unknown[] = [...((carried ?? []) as unknown[])];
    for (const entry of entries)
      for (const id of entry.restoreCarriedEntryIds ?? [])
        if (typeof id === "string" && added.has(id)) ids.push(id);
    if (ids.length > ((carried ?? []) as unknown[]).length) out[RESTORE_CARRIED_KEY] = ids;
  }
  return out;
}

function idOf(item: unknown): string | undefined {
  const id = item !== null && typeof item === "object" ? ownField(item, "id") : undefined;
  return typeof id === "string" ? id : undefined;
}

/** The journal's bytes, read no-follow (a link or a second hard link is refused, as for the document); empty when there is no journal. */
export async function readMemoryJournalBytes(filePath: string): Promise<Buffer> {
  try {
    return (
      await readStoreFileDescriptor(path.resolve(memoryFileJournalPath(filePath)), {
        allowHardlink: false,
      })
    ).bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return Buffer.alloc(0);
    throw error;
  }
}

/** Whether a journal with any byte lies beside the document at `filePath` (no link is followed). */
export async function memoryJournalHasBytes(filePath: string): Promise<boolean> {
  try {
    return (await lstat(memoryFileJournalPath(filePath))).size > 0;
  } catch {
    return false;
  }
}

/** The part of a store's stamp that stands for its journal: `""` when there is none, so a store without a journal keeps its stamp. */
export async function memoryJournalStampPart(filePath: string): Promise<string> {
  try {
    const stats = await lstat(memoryFileJournalPath(filePath));
    return `|j${stats.size}:${stats.mtimeMs}:${stats.ino}`;
  } catch {
    return "";
  }
}

/** The journal size a stamp records, or `undefined` when it records none. */
export function memoryJournalSizeInStamp(stamp: string | undefined): number | undefined {
  const at = stamp?.indexOf("|j") ?? -1;
  if (stamp === undefined || at < 0) return undefined;
  const size = Number(stamp.slice(at + 2, stamp.indexOf(":", at)));
  return Number.isSafeInteger(size) ? size : undefined;
}

/**
 * Inside the store's lock: move the journal at `filePath` aside to `<store>.journal.stale-<tag>` (a free name; `-2`, `-3`... when it
 * is taken), in the directory held from the check to the rename. Returns the new path. A missing journal moves nothing.
 */
export function setAsideMemoryJournal(filePath: string, tag: string): string | undefined {
  const journal = path.resolve(memoryFileJournalPath(filePath));
  refuseLinkedStorePath(journal);
  const held = HeldStoreDirectory.openSync(path.dirname(journal));
  try {
    const name = path.basename(journal),
      safeTag = /^[0-9a-f]{8}$/.test(tag) ? tag : "00000000";
    try {
      if (!lstatSync(held.entry(name)).isFile()) return undefined;
    } catch {
      return undefined;
    }
    for (let n = 1; n < 10_000; n += 1) {
      const target = `${path.basename(filePath)}${MEMORY_FILE_STALE_JOURNAL_INFIX}${safeTag}${n === 1 ? "" : `-${n}`}`;
      try {
        lstatSync(held.entry(target));
        continue;
      } catch {
        /* free */
      }
      held.refuseMovedSync();
      renameSync(held.entry(name), held.entry(target));
      return path.join(path.dirname(journal), target);
    }
    throw new Error("No free name to move a stale memory journal aside to.");
  } catch (error) {
    throw held.namedByPath(error);
  } finally {
    held.closeSync();
  }
}

/** The journals moved aside beside the document at `filePath` (`<store>.journal.stale-*`), as paths beside `filePath`. */
export function staleMemoryJournals(filePath: string): string[] {
  const prefix = `${path.basename(filePath)}${MEMORY_FILE_STALE_JOURNAL_INFIX}`;
  try {
    return readdirSync(path.dirname(path.resolve(filePath)))
      .filter(
        (name) =>
          name.startsWith(prefix) && /^[0-9a-f]{8}(?:-\d+)?$/.test(name.slice(prefix.length)),
      )
      .sort()
      .map((name) => path.join(path.dirname(filePath), name));
  } catch {
    return [];
  }
}

/** For a journal beside no document: the tag of the name it is moved aside to (from its first line's version), or `undefined` when it has no byte. */
export function staleMemoryJournalTagSync(filePath: string): string | undefined {
  let bytes: Buffer;
  try {
    bytes = readStoreFileBytesNoFollowSync(path.resolve(memoryFileJournalPath(filePath)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw error;
  }
  if (bytes.length === 0) return undefined;
  const end = bytes.indexOf(NEWLINE),
    first = parseLine(end < 0 ? bytes : bytes.subarray(0, end))?.base;
  return typeof first === "string" && /^[0-9a-f]{8}/.test(first)
    ? first.slice(0, 8)
    : createHash("sha256").update(bytes).digest("hex").slice(0, 8);
}

/**
 * For an erase check: `raw` (the document as the store reads it, journal included) with every entry of every journal line beside the
 * document appended to its lists, whatever version the line is on: the live journal and each journal moved aside. Throws when a
 * complete line cannot be opened with `key`, so the check reports the erasure as unverifiable instead of passing over bytes it
 * could not read. A torn final fragment holds no entry this store wrote and is not read.
 */
export async function memoryJournalErasureView(
  filePath: string,
  raw: unknown,
  key: Buffer | undefined,
): Promise<unknown> {
  const files = [path.resolve(memoryFileJournalPath(filePath)), ...staleMemoryJournals(filePath)];
  const entries: MemoryJournalEntry[] = [];
  for (const file of files) {
    let bytes: Buffer;
    try {
      bytes = (await readStoreFileDescriptor(file, { allowHardlink: false })).bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
      throw error;
    }
    for (const line of completeLines(bytes)) {
      const parsed = parseLine(line.bytes);
      const entry =
        parsed === undefined
          ? undefined
          : openLine(parsed, Object.hasOwn(parsed.value, "data"), key);
      if (entry === undefined)
        throw new Error("A memory journal line could not be read for the erase check.");
      entries.push(entry);
    }
  }
  if (entries.length === 0) return raw;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("The memory document is not an object; its journal cannot be checked.");
  const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const list of ENTRY_LISTS) {
    const held = ownField(raw, list);
    out[list] = [...(Array.isArray(held) ? held : []), ...entries.flatMap((entry) => entry[list])];
  }
  return out;
}
