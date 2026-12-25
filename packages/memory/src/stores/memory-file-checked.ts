import type { JsonValue, MemoryRecord } from "../types.js";
import { canonicalMemoryJson } from "./memory-store-guards.js";
/**
 * What a `FileMemoryStore` holds and the text of the file it stands for, so a search that looks at the file again does not open, parse and check a text
 * it has checked. The file is still read each time, through the same link checks: another text, by whichever process, size or time, is a new document.
 */
export class CheckedMemoryFile {
  private file: string | undefined;
  private records: ReadonlyMap<string, MemoryRecord> = new Map();
  /** Each record as the file has it. The store hands its records out, so {@link recordsOf} compares them with this before it trusts one. */
  private texts: ReadonlyMap<string, string> = new Map();

  /** The store took up another document: nothing is known about its file until {@link hold}. */
  forget(): void {
    this.file = undefined;
    this.records = new Map();
    this.texts = new Map();
  }
  /** `file` was read and checked, and `records` are its records. */
  holdRead(file: string, records: ReadonlyMap<string, MemoryRecord>): void {
    const texts = orUndefined(
      () => new Map([...records].map(([id, record]) => [id, JSON.stringify(record)])),
    );
    if (texts !== undefined) this.hold(file, records, texts);
  }
  /**
   * The record texts of a document this store is about to write, or undefined when it cannot stand for the file: a new record is read back by `check`,
   * the store's own check of a document, and must come out as it went in. Taken in the step that builds the document, and never a reason for that
   * step to fail: a record nested so deep that it cannot be compared is saved as before.
   */
  written(
    records: ReadonlyMap<string, MemoryRecord>,
    check: (records: JsonValue[]) => readonly MemoryRecord[],
  ): ReadonlyMap<string, string> | undefined {
    return orUndefined(() => {
      const texts = new Map<string, string>();
      const fresh: string[] = [];
      for (const [id, record] of records) {
        const known = this.records.get(id) === record ? this.texts.get(id) : undefined;
        const text = known ?? JSON.stringify(record);
        if (known === undefined) fresh.push(text);
        texts.set(id, text);
      }
      const back = check(fresh.map((text) => JSON.parse(text) as JsonValue));
      return back.length === fresh.length &&
        back.every((record, at) => canonical(JSON.stringify(record)) === canonical(fresh[at]!))
        ? texts
        : undefined;
    });
  }
  /** `file` stands for `records`, whose texts are `texts`. */
  hold(
    file: string,
    records: ReadonlyMap<string, MemoryRecord>,
    texts: ReadonlyMap<string, string>,
  ): void {
    this.file = file;
    this.records = new Map(records);
    this.texts = texts;
  }
  /**
   * The held records when `file` is the text they stand for and none of them was changed in memory since; undefined when the file has to be checked.
   * With `ids`, only those are compared: a caller that uses no other record does not pay for all of them.
   */
  recordsOf(
    file: string,
    ids: Iterable<string> = this.records.keys(),
  ): ReadonlyMap<string, MemoryRecord> | undefined {
    if (this.file === undefined || this.file !== file) return undefined;
    return orUndefined(() => {
      for (const id of ids) {
        const record = this.records.get(id);
        if (record !== undefined && JSON.stringify(record) !== this.texts.get(id)) return undefined;
      }
      return this.records;
    });
  }
}
/** Whether two records hold the same, in whatever order their fields stand. Mostly their texts are equal already. */
export function isSameRecord(one: MemoryRecord, other: MemoryRecord): boolean {
  const [a, b] = [JSON.stringify(one), JSON.stringify(other)];
  return a === b || canonical(a) === canonical(b);
}
/** What `take` gives, or undefined when it cannot be taken: the store then reads and checks the file itself. */
function orUndefined<T>(take: () => T): T | undefined {
  try {
    return take();
  } catch {
    return undefined;
  }
}
const canonical = (text: string): string => canonicalMemoryJson(JSON.parse(text) as JsonValue);
