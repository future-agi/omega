// Read a growing JSONL file again without parsing again what was read before.
//
// A file that is only appended to has the same first bytes at every read. This reader keeps the records of the lines it
// has read and a sha256 of those bytes. The next read hashes the same bytes again and parses only what follows them.
// Every read looks at every byte: a file whose earlier part was changed, cut short or replaced, whatever its size and
// times say, is read anew from its start.

import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, openSync, readSync } from "node:fs";
import { parseJsonl } from "./persistence.js";

const CHUNK_BYTES = 1024 * 1024;

/** One read of the whole file. */
export interface JsonlPrefixRead<T> {
  /** Every record of the file, as `readJsonlSync` finds them. They are frozen: a later read gives out the same ones. */
  readonly records: readonly T[];
  /** How many of the first records are those of the read before, their bytes unchanged. */
  readonly kept: number;
}

/** Make a reader for one file. It takes no lock: the caller reads inside its own critical section. */
export function createJsonlPrefixReader<T>(filePath: string): () => JsonlPrefixRead<T> {
  let records: T[] = [];
  let bytes = 0;
  let digest = "";

  return () => {
    if (!existsSync(filePath)) {
      [records, bytes, digest] = [[], 0, ""];
      return { records: [], kept: 0 };
    }
    const fd = openSync(filePath, constants.O_RDONLY);
    try {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      let hash = createHash("sha256");
      let at = 0;
      while (at < bytes) {
        const read = readSync(fd, chunk, 0, Math.min(CHUNK_BYTES, bytes - at), at);
        if (read === 0) break;
        hash.update(chunk.subarray(0, read));
        at += read;
      }
      if (at !== bytes || (bytes > 0 && hash.copy().digest("hex") !== digest)) {
        [records, bytes, hash] = [[], 0, createHash("sha256")];
      }
      const kept = records.length;

      const parts: Buffer[] = [];
      for (at = bytes; ; ) {
        const part = Buffer.allocUnsafe(at === bytes ? 64 * 1024 : CHUNK_BYTES);
        const read = readSync(fd, part, 0, part.length, at);
        if (read === 0) break;
        parts.push(part.subarray(0, read));
        at += read;
      }
      const added = Buffer.concat(parts);
      // A last line without its newline can still grow, so it is read again the next time.
      const whole = added.subarray(0, added.lastIndexOf(0x0a) + 1);
      for (const record of frozenRecords<T>(whole)) records.push(record);
      bytes += whole.length;
      digest = hash.update(whole).digest("hex");
      return {
        records: [...records, ...frozenRecords<T>(added.subarray(whole.length))],
        kept,
      };
    } finally {
      closeSync(fd);
    }
  };
}

function frozenRecords<T>(data: Buffer): readonly T[] {
  const { records } = parseJsonl<T>(data.toString("utf8"));
  records.forEach(freezeDeep);
  return records;
}

function freezeDeep(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  Object.values(value).forEach(freezeDeep);
  Object.freeze(value);
}
