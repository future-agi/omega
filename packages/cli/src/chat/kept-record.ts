/**
 * The record of a chat between two saves. A chat is one JSON file, and each save writes the whole of it, several times in a turn.
 * So the record stays here as it stands in that file, together with the text of each of its parts: a save then reads nothing, and
 * masks and spells out only what is new. The bytes are the ones that `stringifyRedacted` gives for the whole record
 * (kept-record.test.ts holds the two together).
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { DurableRunRecord, JsonValue } from "@omega/core";
import {
  maskingByParts,
  type RedactionMemo,
  sameSecretValues,
} from "../connect/known-secret-values.js";
import { ownField } from "../own-fields.js";

/** A record as it stands in its file. Nobody changes it: others get it by `copyOf`. */
export interface KeptRecord {
  /** {@link fileMarkNow} of the file. Once somebody else wrote it, it has another one. */
  readonly mark: string;
  readonly record: DurableRunRecord;
  /** The SHA-256 of the file. */
  readonly sum: string;
  /** What was masked in it; undefined for a record that was only read. */
  readonly values?: readonly string[];
}

/** What of a file changes with each write, also with one that leaves its size and sets its time back. Undefined when it is not there. */
export function fileMarkNow(file: string): string | undefined {
  try {
    const { ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
    return `${ino} ${size} ${mtimeNs} ${ctimeNs}`;
  } catch {
    return undefined;
  }
}

/** Whether both are the same file with the same content: a new name alone gives a file another last time. */
export const isSameFile = (left: string | undefined, right: string | undefined): boolean =>
  left !== undefined &&
  right !== undefined &&
  left.slice(0, left.lastIndexOf(" ")) === right.slice(0, right.lastIndexOf(" "));

/** For whoever asked: fields can be set in it and in its metadata, and the kept one stays as it is. */
export const copyOf = (record: DurableRunRecord): DurableRunRecord => ({
  ...record,
  ...(record.metadata === undefined ? {} : { metadata: { ...record.metadata } }),
});

const texts = new WeakMap<object, string>();
/** Each saved message as JSON. Those of a kept record are the same objects at the next save, so only the new ones are spelled out. */
export const rowTexts = (rows: readonly JsonValue[]): string[] =>
  rows.map((row) => {
    if (!isObject(row)) return JSON.stringify(row);
    const text = texts.get(row) ?? JSON.stringify(row);
    texts.set(row, text);
    return text;
  });

/** A record as a save writes it. */
export interface RecordText {
  readonly bytes: Buffer;
  /** As it reads back. */
  readonly record: DurableRunRecord;
  readonly sum: string;
  /** SHA-256 of `updatedAt` and the metadata as JSON, which the list of the chats holds. */
  readonly revision: string;
  /** The bytes are written: the next save may use their room. */
  readonly done: () => void;
}

/** The text of a part: with the line breaks and spaces of its place in the file, and without any. */
interface Part {
  readonly depth: number;
  readonly spaced: Buffer;
  readonly plain: Buffer;
}

/** Texts that stand one behind the other. */
class Pieces {
  private pieces: (Buffer | string)[] = [];

  add(...pieces: (Buffer | string)[]): void {
    this.pieces.push(...pieces);
  }

  get length(): number {
    return this.pieces.length;
  }

  cutTo(length: number): void {
    this.pieces.length = length;
  }

  get size(): number {
    return this.pieces.reduce((sum, piece) => sum + Buffer.byteLength(piece), 0);
  }

  into(room: Buffer): Buffer {
    let at = 0;
    for (const piece of this.pieces)
      at += typeof piece === "string" ? room.write(piece, at) : piece.copy(room, at);
    return room.subarray(0, at);
  }
}

type Masking = ReturnType<typeof maskingByParts>;
type Entry = (key: string, value: unknown) => JsonValue | undefined;

/** Lists of the record itself whose entries are parts of their own. In the metadata those of every list are. */
const LISTS: ReadonlySet<string> = new Set(["checkpoints"]);
/** Largest scratch buffer retained between saves; bigger writes release their buffer to GC on done(). */
const MAX_RETAINED_ROOM_BYTES = 512 * 1024;
/** Total cached serialized part bytes (`spaced` + `plain` Buffers) retained in memory across saves. */
const MAX_CACHED_PART_BYTES = 2 * 1024 * 1024;

export class RecordParts {
  /** By the objects that were made here from the masked text (bounded FIFO by serialized Buffer bytes). */
  private known = new Map<object, Part>();
  private knownBytes = 0;
  private values: readonly string[] = [];
  /** The record that was put together last. */
  private last: DurableRunRecord | undefined;
  /** Used again and again: a new one for each save would be megabytes for the garbage collection. */
  private room: Buffer | undefined;

  /** Undefined when a private key stands in the record: then pieces of that key are looked for in the whole text. */
  textOf(
    record: DurableRunRecord,
    values: readonly string[],
    memo: RedactionMemo,
  ): RecordText | undefined {
    // A value that became known since is looked for in every part again.
    if (!sameSecretValues(this.values, values)) this.forget();
    this.values = values;
    const last = this.last?.metadata;
    const masking = maskingByParts(values, memo);
    const file = new Pieces();
    /** The metadata alone, without spaces. */
    const plain = new Pieces();
    const inMetadata: Entry = (key, value) => {
      const before = last === undefined ? undefined : ownField(last, key);
      return Array.isArray(value)
        ? this.list(value, Array.isArray(before) ? before : [], 2, masking, file, plain)
        : this.part(value, before, 2, masking, file, plain);
    };
    const made = this.object(record, 0, masking, file, undefined, (key, value) => {
      if (key === "metadata" && isObject(value))
        return this.object(value, 1, masking, file, plain, inMetadata);
      return LISTS.has(key) && Array.isArray(value)
        ? this.list(value, [], 1, masking, file, undefined)
        : this.part(value, undefined, 1, masking, file, undefined);
    }) as unknown as DurableRunRecord;
    file.add("\n");
    if (masking.holdsPrivateKey()) {
      this.forget();
      return undefined;
    }
    this.last = made;
    const size = file.size;
    const room = this.room !== undefined && this.room.length >= size ? this.room : roomFor(size);
    this.room = undefined;
    // Without the spaces it is never longer.
    const revision = createHash("sha256")
      .update(`${made.updatedAt}\u0000`)
      .update(plain.length === 0 ? "null" : plain.into(room))
      .digest("hex");
    const bytes = file.into(room);
    return {
      bytes,
      record: made,
      sum: createHash("sha256").update(bytes).digest("hex"),
      revision,
      done: () => {
        if (room.length <= MAX_RETAINED_ROOM_BYTES) this.room = room;
      },
    };
  }

  private forget(): void {
    this.known.clear();
    this.knownBytes = 0;
    this.last = undefined;
  }

  private rememberPart(key: object, part: Part): void {
    const partBytes = part.spaced.byteLength + part.plain.byteLength;
    if (partBytes > MAX_CACHED_PART_BYTES) return;
    const prev = this.known.get(key);
    if (prev !== undefined) {
      this.knownBytes -= prev.spaced.byteLength + prev.plain.byteLength;
      this.known.delete(key);
    }
    this.known.set(key, part);
    this.knownBytes += partBytes;
    for (const [oldestKey, oldest] of this.known) {
      if (this.knownBytes <= MAX_CACHED_PART_BYTES || oldestKey === key) break;
      this.known.delete(oldestKey);
      this.knownBytes -= oldest.spaced.byteLength + oldest.plain.byteLength;
    }
  }

  private object(
    value: object,
    depth: number,
    masking: Masking,
    file: Pieces,
    plain: Pieces | undefined,
    entry: Entry,
  ): JsonValue {
    const made: [string, JsonValue][] = [];
    file.add("{");
    plain?.add("{");
    for (const [key, field] of Object.entries(value)) {
      const name = masking.name(key);
      const [before, plainBefore] = [file.length, plain?.length ?? 0];
      file.add(`${made.length === 0 ? "" : ","}${lineAt(depth + 1)}${name}: `);
      plain?.add(`${made.length === 0 ? "" : ","}${name}:`);
      const written = entry(key, field);
      if (written === undefined) {
        // JSON leaves such a field out.
        file.cutTo(before);
        plain?.cutTo(plainBefore);
      } else made.push([key, written]);
    }
    file.add(made.length === 0 ? "}" : `${lineAt(depth)}}`);
    plain?.add("}");
    return Object.fromEntries(made);
  }

  private list(
    values: readonly unknown[],
    before: readonly unknown[],
    depth: number,
    masking: Masking,
    file: Pieces,
    plain: Pieces | undefined,
  ): JsonValue {
    file.add("[");
    plain?.add("[");
    const made = Array.from(values, (value, index): JsonValue => {
      file.add(`${index === 0 ? "" : ","}${lineAt(depth + 1)}`);
      if (index > 0) plain?.add(",");
      const written = this.part(value, before[index], depth + 1, masking, file, plain);
      if (written !== undefined) return written;
      file.add("null");
      plain?.add("null");
      return null;
    });
    file.add(made.length === 0 ? "]" : `${lineAt(depth)}]`);
    plain?.add("]");
    return made;
  }

  /**
   * A part of the record, masked. One that was made here before is not looked at again, and neither is one that somebody made anew
   * and that says the same as what stood `before` in its place.
   */
  private part(
    given: unknown,
    before: unknown,
    depth: number,
    masking: Masking,
    file: Pieces,
    plain: Pieces | undefined,
  ): JsonValue | undefined {
    const isKnown = isObject(given) && this.known.has(given);
    const value = !isKnown && isObject(before) && isDeepStrictEqual(given, before) ? before : given;
    const written = isObject(value) ? this.known.get(value) : undefined;
    if (written?.depth === depth) {
      file.add(written.spaced);
      plain?.add(written.plain);
      return value as JsonValue;
    }
    const text = masking.text(value, 2);
    if (text === undefined) return undefined;
    const made = JSON.parse(text) as JsonValue;
    // A line break inside of a text is spelled out in JSON: each one here is between two parts.
    const spaced = Buffer.from(text.replaceAll("\n", lineAt(depth)));
    const bare = Buffer.from(JSON.stringify(made));
    if (isObject(made)) this.rememberPart(made, { depth, spaced, plain: bare });
    file.add(spaced);
    plain?.add(bare);
    return made;
  }
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
const lineAt = (depth: number): string => `\n${"  ".repeat(depth)}`;
/** A bit more than now: the chat grows. */
const roomFor = (size: number): Buffer =>
  Buffer.allocUnsafeSlow(Math.max(64 * 1024, Math.ceil(size * 1.25)));
