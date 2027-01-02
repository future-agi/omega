import { existsSync } from "node:fs";
import { ensurePrivateOmegaDir } from "../config.js";
import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";
import { changeLinesInPlace, maskLinesInPlace, typedJsonLine as jsonLineOf } from "../../connect/masked-lines-in-place.js";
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

/** The lines of an earlier version that must not stay as they are, each with what stays of it. Each line is looked at once: a start waits for it. */
function linesToChange(lines: readonly string[]): ReadonlyMap<string, string> {
  return new Map(
    lines.flatMap((line) => { const left = whatStays(line); return left === undefined ? [] : [[line, left] as const]; }),
  );
}

/**
 * What stays of a line that an earlier version wrote: nothing when a key is in it. It is changed where it stands, and blanks take its
 * place. So no other line moves, whatever another window writes meanwhile, and none is lost when this process ends
 * or the disk is full. Undefined for a line that stays as it is.
 */
function whatStays(line: string): string | undefined {
  return holdsKey(line) || parseInputHistoryJsonl(line).some(mustNotStay) ? "" : undefined;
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
      // A link leads to a file that is not the history's own: it is neither read nor changed.
      if (isNoPlainFile(filePath)) return [];
      maskLinesInPlace(filePath);
      // Of a file that is longer than it may be only its end counts, and the next line that is typed shortens it.
      const end = endOfFile(filePath, maxFileBytes);
      if (end === undefined) return [];
      const lines = end.text.split("\n");
      const changed = linesToChange(lines);
      if (changed.size > 0) changeLinesInPlace(filePath, (line) => changed.get(line));
      // A file that can not be written is read all the same, and the next start tries again.
      const raw = lines.map((line) => changed.get(line) ?? line).join("\n");
      lineCount = raw.split("\n").filter((l) => l.trim().length > 0).length;
      byteCount = Math.max(end.size, Buffer.byteLength(raw, "utf8"));
      return parseInputHistoryJsonl(raw, cap, maxEntryBytes);
    } catch {
      return [];
    }
  };
  const prime = (): readonly string[] => {
    const entries = withLookedAt(takeAhead(filePath), readEntries);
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
      if (mustNotStay(line)) return;
      if (!primed) {
        prime(); // dedup works against the previous session's newest entry too
      }
      if (line === last) {
        return;
      }
      try {
        if (isNoPlainFile(filePath)) return;
        ensurePrivateOmegaDir(path.dirname(filePath));
        const masked = typedJsonLine({ at: new Date().toISOString(), text: line });
        if (masked === undefined) return;
        maskLinesInPlace(filePath); // more keys can be known than at the start
        const record = `${masked}\n`;
        appendToFile(filePath, record, `${typedJsonLine({ text: line })}\n`, 0o600);
        last = line;
        lineCount += 1;
        byteCount += Buffer.byteLength(record, "utf8");
        if (lineCount > cap + COMPACT_SLACK || byteCount > maxFileBytes) {
          // Compact to the newest entries that fit BOTH caps (count and bytes). Timestamps of
          // compacted entries are dropped — only the recallable text matters to ↑/⌃R.
          const keptNewestFirst: string[] = [];
          let keptBytes = 0;
          const isShorter = shortenFile(filePath, (lines, isTwice) => {
            for (const text of newestFirst(lines, isTwice, cap, maxEntryBytes)) {
              const compact = typedJsonLine({ text });
              if (compact === undefined) return undefined;
              const size = Buffer.byteLength(compact, "utf8") + 1;
              if (keptBytes + size > maxFileBytes) break;
              keptNewestFirst.push(`${compact}\n`);
              keptBytes += size;
            }
            return keptNewestFirst.reverse().join("");
          });
          // Not now, somebody has the file open: the next start tries again, or this chat some lines later.
          lineCount = isShorter ? keptNewestFirst.length : cap;
          byteCount = isShorter ? keptBytes : 0;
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

import { regExpTest } from "../../own-fields.js"; // last, so the documented line numbers above stay
import { SERVER_VALUES } from "../hidden-keys.js";
import { appendToFile, shortenFile } from "../../connect/replaced-file.js";
import { withoutServerPasswords } from "../address-password.js";

/** `/mcp add` with a value for the server, which is often a key that looks like none. */
const givesAServerValues = (line: string): boolean => regExpTest(/^\/mcp\s+add\s/iu, line) && regExpTest(SERVER_VALUES, line);
const mustNotStay = (line: string): boolean => holdsKey(line) || givesAServerValues(line);

/** A typed line as it is stored: of a server's address without its password. */
const typedJsonLine = (entry: { readonly at?: string; readonly text: string | undefined }): string | undefined =>
  jsonLineOf({ ...entry, text: withoutServerPasswords(entry.text ?? "") });

/** The entries of a file as they are recalled: without the lines that must not stay. */
function entriesIn(raw: string, cap: number, maxEntryBytes: number): readonly string[] {
  const lines = raw.split("\n");
  const changed = linesToChange(lines);
  return parseInputHistoryJsonl(lines.map((line) => changed.get(line) ?? line).join("\n"), cap, maxEntryBytes);
}

/** What stays of a file that is shortened. Where lines stand twice, because a window ended in the middle of it, each one counts once. */
function newestFirst(raw: string, isTwice: boolean, cap: number, maxEntryBytes: number): readonly string[] {
  const all = entriesIn(raw, isTwice ? Number.POSITIVE_INFINITY : cap, maxEntryBytes);
  const newest = [...all].reverse();
  return isTwice ? [...new Set(newest)].slice(0, cap) : newest;
}

/** What the last look ahead found, for the one store that reads this file next. */
let ahead: { readonly file: string; readonly found: WithoutKeys } | undefined;
function takeAhead(file: string): WithoutKeys | undefined {
  const last = ahead;
  ahead = undefined;
  return last?.file === file ? last.found : undefined;
}
/**
 * Looks for keys in the old lines while the rest of the chat loads. The first drawing of the chat reads all of them, and a thousand lines held it,
 * and every key that was typed meanwhile, for a tenth of a second. Never fails: then the first drawing does all of it, as with a file that is
 * longer than it may be, or is no plain file: nothing of such a one is read here.
 */
export async function readHistoryAhead(filePath: string, turn: () => Promise<void>): Promise<void> {
  try {
    const raw = await plainFileText(filePath, INPUT_HISTORY_MAX_FILE_BYTES);
    if (raw === undefined) return;
    const found = await lookForKeysAhead(new Set([...raw.split("\n"), ...parseInputHistoryJsonl(raw, Number.POSITIVE_INFINITY)]), turn);
    ahead = { file: filePath, found };
  } catch {
    // no history yet
  }
}
import { endOfFile, isNoPlainFile, plainFileText } from "../../connect/bounded-file.js";
import { lookForKeysAhead, withLookedAt, type WithoutKeys } from "../typed-keys.js";

function normHist(t: string): string { return t.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase(); }
function buildBoundaryRe(v: string, includeDash: boolean): RegExp { let out = ""; let ws = false; const trimmed = v.trim(); for (const ch of trimmed) { if (ch <= " ") { if (!ws) { out += "\\s+"; ws = true; } } else { ws = false; out += ".*+?^${}()|[]\\".includes(ch) ? `\\${ch}` : ch; } } const cls = includeDash ? "[A-Za-z0-9_-]" : "[A-Za-z0-9_]"; const lead = trimmed.length > 0 && regExpTest(includeDash ? /^[A-Za-z0-9_-]/u : /^[A-Za-z0-9_]/u, trimmed) ? `(?<!${cls})` : ""; const trail = trimmed.length > 0 && regExpTest(includeDash ? /[A-Za-z0-9_-]$/u : /[A-Za-z0-9_]$/u, trimmed) ? `(?!${cls})` : ""; return new RegExp(`${lead}${out}${trail}`, "iu"); }
export function scrubInputHistoryFile(filePath: string, facts: readonly string[], forgetQuery?: string, secretValues?: readonly string[]): { readonly scrubbed: number } {
  const needles = new Set<string>();
  for (const raw of facts) { const n = normHist(raw); if (n.length >= 4) needles.add(n); let e = n.length; while (e > 0 && ".!?。।".includes(n[e - 1]!)) e -= 1; const p = n.slice(0, e).trim(); if (p.length >= 4) needles.add(p); }
  const needleRes = [...needles].map((nd) => buildBoundaryRe(nd, false));
  const secretRes = (secretValues ?? []).filter((v) => v.trim().length >= 4).map((v) => buildBoundaryRe(v, true));
  const qNorm = forgetQuery !== undefined ? normHist(forgetQuery) : "";
  if (needleRes.length === 0 && secretRes.length === 0 && qNorm.length < 2) return { scrubbed: 0 };
  try {
    if (!existsSync(filePath) || isNoPlainFile(filePath)) return { scrubbed: 0 };
    let scrubbed = 0;
    changeLinesInPlace(filePath, (line) => {
      const t = line.trim();
      if (t.length === 0) return undefined;
      let text = t;
      try { const o: unknown = JSON.parse(t); if (o !== null && typeof o === "object" && typeof (o as { text?: unknown }).text === "string") text = (o as { text: string }).text; } catch {}
      const n = normHist(text);
      if (n.length === 0) return undefined;
      for (const re of needleRes) if (regExpTest(re, n)) { scrubbed += 1; return ""; }
      for (const re of secretRes) if (regExpTest(re, text)) { scrubbed += 1; return ""; }
      if (qNorm.length >= 2 && regExpTest(/^\/forget\b/iu, n) && n.includes(qNorm)) { scrubbed += 1; return ""; }
      return undefined;
    });
    return { scrubbed };
  } catch { return { scrubbed: 0 }; }
}
