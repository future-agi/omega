import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { ensurePrivateOmegaDir } from "../config.js";
import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";
import { maskLinesInPlace, typedJsonLine } from "../../connect/masked-lines-in-place.js";
import { holdsKey } from "../typed-keys.js";

/**
 * W1-13 — durable cross-session composer input history. Every submitted line (prompts, `!shell`,
 * slash commands) appends to `~/.omega/chat-input-history.jsonl` (one `{at, text}` JSON object per
 * line, owner-only), so ↑ recall and ⌃R search reach PRIOR sessions from the first launch after
 * upgrade. Cap {@link INPUT_HISTORY_CAP} entries; consecutive duplicates are skipped (shell
 * `ignoredups`). The file is also BYTE-bounded: entries over
 * {@link INPUT_HISTORY_MAX_ENTRY_BYTES} are never stored or recalled (a multi-megabyte expanded
 * paste is not recallable input — and would pin its payload in memory on every first render), and
 * a rewrite keeps the whole file under {@link INPUT_HISTORY_MAX_FILE_BYTES}. A line that holds a key is
 * never stored, and one that an earlier version stored is taken out when the file is read. Everything is
 * fail-soft: a store that cannot read or write keeps the live session working — only durability is
 * lost.
 */

export const INPUT_HISTORY_CAP = 1000;
/** Per-entry byte ceiling (UTF-8): anything larger — e.g. an expanded giant paste — is skipped. */
export const INPUT_HISTORY_MAX_ENTRY_BYTES = 64 * 1024;
/** Whole-file byte ceiling (UTF-8), enforced whenever the file is rewritten (compaction). */
export const INPUT_HISTORY_MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Compaction slack: rewrite the file only once it exceeds cap by this many lines (amortizes IO). */
const COMPACT_SLACK = 64;

export interface TuiInputHistoryStore {
  /** True when appends outlive this process (the file store). */
  readonly persistent: boolean;
  /** Stored lines, oldest → newest, at most the cap. */
  readonly load: () => readonly string[];
  /** Record one submitted line. Empty lines and consecutive duplicates are skipped. */
  readonly append: (line: string) => void;
}

/** The durable history file, honoring `OMEGA_HOME` like the rest of the config system. */
export function tuiInputHistoryFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "chat-input-history.jsonl");
}

/**
 * Parse a JSONL body into history entries (pure). A corrupt line loses ONE entry, never the whole
 * history; consecutive duplicates collapse; entries over the per-entry byte cap are skipped (a
 * pre-cap file may hold giant paste payloads that must never reach the composer); only the newest
 * `cap` entries survive.
 */
export function parseInputHistoryJsonl(
  raw: string,
  cap = INPUT_HISTORY_CAP,
  maxEntryBytes = INPUT_HISTORY_MAX_ENTRY_BYTES
): readonly string[] {
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const text = parsed !== null && typeof parsed === "object" ? (parsed as { text?: unknown }).text : undefined;
      if (
        typeof text === "string" &&
        text.length > 0 &&
        text !== out[out.length - 1] &&
        Buffer.byteLength(text, "utf8") <= maxEntryBytes
      ) {
        out.push(text);
      }
    } catch {
      // skip the corrupt line
    }
  }
  return out.slice(-cap);
}

/** The file without its lines that hold a key; every other line stays as it is, also one that can not be read. */
function withoutKeyLines(raw: string): string {
  const lines = raw.split("\n");
  const kept = lines.filter((line) => !holdsKey(line) && !parseInputHistoryJsonl(line).some(holdsKey));
  return kept.length === lines.length ? raw : kept.join("\n");
}

/** Its rights stay. A file that can not be written is read all the same. */
function writeInPlace(filePath: string, latin1: string): void {
  try {
    writeFileSync(filePath, latin1, "latin1");
  } catch {
    // the lines with a key are not recalled, and the next start tries again
  }
}

/** The real store: append-only JSONL with amortized compaction back down to the count + byte caps. */
export function fileTuiInputHistoryStore(
  filePath = tuiInputHistoryFilePath(),
  cap = INPUT_HISTORY_CAP,
  maxEntryBytes = INPUT_HISTORY_MAX_ENTRY_BYTES,
  maxFileBytes = INPUT_HISTORY_MAX_FILE_BYTES
): TuiInputHistoryStore {
  let last: string | undefined; // newest stored text — drives the consecutive-dup skip
  let lineCount = 0; // raw (pre-parse) line count — drives count-cap compaction
  let byteCount = 0; // raw file bytes — drives byte-cap compaction
  let primed = false;
  const readEntries = (): readonly string[] => {
    try {
      if (!existsSync(filePath)) {
        lineCount = 0;
        byteCount = 0;
        return [];
      }
      maskLinesInPlace(filePath);
      // One sign for each byte, so that the other lines stay as they are, whatever is in them.
      const stored = readFileSync(filePath, "latin1");
      const kept = withoutKeyLines(stored);
      if (kept !== stored) writeInPlace(filePath, kept);
      const raw = Buffer.from(kept, "latin1").toString("utf8");
      lineCount = raw.split("\n").filter((l) => l.trim().length > 0).length;
      byteCount = Buffer.byteLength(raw, "utf8");
      return parseInputHistoryJsonl(raw, cap, maxEntryBytes);
    } catch {
      return [];
    }
  };
  const prime = (): readonly string[] => {
    const entries = readEntries();
    last = entries[entries.length - 1];
    primed = true;
    return entries;
  };
  return {
    persistent: true,
    load: prime,
    append: (line) => {
      if (line.length === 0 || Buffer.byteLength(line, "utf8") > maxEntryBytes) {
        // Oversized (e.g. an expanded multi-megabyte paste) is never persisted — recalling it via ↑
        // would dump the payload back into the composer, and one entry could balloon the file.
        return;
      }
      if (holdsKey(line)) return;
      if (!primed) {
        prime(); // dedup works against the previous session's newest entry too
      }
      if (line === last) {
        return;
      }
      try {
        ensurePrivateOmegaDir(path.dirname(filePath));
        const masked = typedJsonLine({ at: new Date().toISOString(), text: line });
        if (masked === undefined) return;
        maskLinesInPlace(filePath); // more keys can be known than at the start
        const record = `${masked}\n`;
        appendFileSync(filePath, record, { mode: 0o600 });
        last = line;
        lineCount += 1;
        byteCount += Buffer.byteLength(record, "utf8");
        if (lineCount > cap + COMPACT_SLACK || byteCount > maxFileBytes) {
          // Compact to the newest entries that fit BOTH caps (count and bytes). Timestamps of
          // compacted entries are dropped — only the recallable text matters to ↑/⌃R.
          const entries = readEntries();
          const keptNewestFirst: string[] = [];
          let keptBytes = 0;
          for (let i = entries.length - 1; i >= 0; i -= 1) {
            const masked = typedJsonLine({ text: entries[i] });
            if (masked === undefined) return;
            const compactLine = `${masked}\n`;
            const size = Buffer.byteLength(compactLine, "utf8");
            if (keptNewestFirst.length >= cap || keptBytes + size > maxFileBytes) {
              break;
            }
            keptNewestFirst.push(compactLine);
            keptBytes += size;
          }
          writeFileSync(filePath, keptNewestFirst.reverse().join(""), { mode: 0o600 });
          lineCount = keptNewestFirst.length;
          byteCount = keptBytes;
        }
      } catch {
        // fail-soft: in-session history keeps working; only durability is lost
      }
    },
  };
}

/** Session-only store (bare mounts / tests) — same contract, nothing touches the disk. */
export function memoryTuiInputHistoryStore(
  initial: readonly string[] = [],
  cap = INPUT_HISTORY_CAP,
  maxEntryBytes = INPUT_HISTORY_MAX_ENTRY_BYTES
): TuiInputHistoryStore {
  let entries: readonly string[] = initial
    .filter((text, i) => text.length > 0 && text !== initial[i - 1] && Buffer.byteLength(text, "utf8") <= maxEntryBytes)
    .slice(-cap);
  return {
    persistent: false,
    load: () => entries,
    append: (line) => {
      if (line.length === 0 || line === entries[entries.length - 1] || Buffer.byteLength(line, "utf8") > maxEntryBytes) {
        return;
      }
      entries = [...entries, line].slice(-cap);
    },
  };
}
