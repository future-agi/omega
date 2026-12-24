import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileComposerDraftStore, tuiComposerDraftFilePath } from "./composer-draft-store.js";
import { ensurePrivateOmegaDir } from "../config.js";
import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";
import { redactSecretsInText } from "@omega/core";
import { maskSecretsWith, sameLine, withoutKeys } from "./form-command.js";

// `omega sessions rm` has no App that does it, and compares lines by the same rules.
maskSecretsWith(redactSecretsInText);

/** The retention policy for the durable composer history. */
export type TuiInputHistoryRetention =
  | { readonly mode: "off" }
  | { readonly mode: "days"; readonly value: number }
  | { readonly mode: "count"; readonly value: number };

export interface TuiInputHistorySettings {
  readonly retention?: TuiInputHistoryRetention;
  /** Mask secret-shaped input before it reaches the history file. Defaults to true. */
  readonly maskSecrets?: boolean;
  /** Test seam for age-based retention. */
  readonly now?: () => number;
}

/** W1-13 — durable cross-session composer input history. */
export const INPUT_HISTORY_CAP = 1000;
/** Per-entry byte ceiling (UTF-8): anything larger — e.g. an expanded giant paste — is skipped. */
export const INPUT_HISTORY_MAX_ENTRY_BYTES = 64 * 1024;
/** Whole-file byte ceiling (UTF-8), enforced whenever the file is rewritten (compaction). */
export const INPUT_HISTORY_MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Compaction slack: rewrite the file only once it exceeds cap by this many lines (amortizes IO). */
const COMPACT_SLACK = 64;
const DAY_MS = 24 * 60 * 60 * 1000;

interface InputHistoryRecord {
  readonly text: string;
  readonly at?: string;
  /** The chat sessions it was typed in: more than one when they typed the same line one after the other. */
  readonly sessions?: readonly string[];
}

export interface TuiInputHistoryStore {
  /** True when appends outlive this process (the file store). */
  readonly persistent: boolean;
  /** Stored lines, oldest → newest, at most the configured cap. */
  readonly load: () => readonly string[];
  /**
   * Record one submitted line, with the record id of the session it was typed in, so that deleting the session finds it and
   * not one of the same name (another user's, or in another folder). Empty lines,
   * secret-shaped input, and consecutive duplicates are handled by policy.
   */
  readonly append: (line: string, sessionId?: string) => void;
  /** Remove one entry by its oldest → newest index. */
  readonly removeAt: (index: number) => boolean;
  /** Remove the newest entry equal to `line` (as typed or as masked). False when none is stored. */
  readonly removeLast: (line: string) => boolean;
  /** Remove every stored entry, using an atomic replacement so other chats never write stale lines back. */
  readonly clear: () => boolean;
  /**
   * Remove every stored entry that was typed in one of `sessionIds`, or that names no session and matches one of the supplied
   * prompts; the number removed. An entry other sessions typed too stays for them. `false` when the file could not be read
   * or changed, so they can still be in it.
   */
  readonly remove: (lines: readonly string[], sessionIds?: readonly string[]) => number | false;
  /** How many stored entries name no session and are not known to be older than `since`; with `undated`, entries without a time count. */
  readonly unattributedSince: (since: string | undefined, undated: boolean) => number;
}

/** The durable history file, honoring `OMEGA_HOME` like the rest of the config system. */
export function tuiInputHistoryFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "chat-input-history.jsonl");
}

function parseRetention(value: unknown): TuiInputHistoryRetention | undefined {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "off" || normalized === "none" || normalized === "disabled") return { mode: "off" };
    const days = /^(?:days?|d)[:=]?([0-9]+)$/u.exec(normalized) ?? /^(\d+)d$/u.exec(normalized);
    if (days !== null) {
      const count = Number(days[1]);
      return count > 0 ? { mode: "days", value: count } : { mode: "off" };
    }
    const count = /^(?:count|entries?)[:=]?([0-9]+)$/u.exec(normalized);
    if (count !== null) {
      const size = Number(count[1]);
      return size > 0 ? { mode: "count", value: size } : { mode: "off" };
    }
    if (/^\d+$/u.test(normalized)) {
      const size = Number(normalized);
      return size > 0 ? { mode: "count", value: size } : { mode: "off" };
    }
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.mode === "off") return { mode: "off" };
  for (const mode of ["days", "count"] as const) {
    const candidate = record[mode] ?? (record.mode === mode ? record.value : undefined);
    if (typeof candidate === "number" && Number.isSafeInteger(candidate)) {
      return candidate > 0 ? { mode, value: candidate } : { mode: "off" };
    }
  }
  return undefined;
}

/**
 * Read the user-scoped history setting. Both a config object and an environment override are
 * supported so the setting works before the chat config has been loaded by an embedding caller.
 * Example: `{ "chat": { "inputHistory": { "retention": { "days": 30 }, "maskSecrets": true } } }`.
 */
export function readTuiInputHistorySettings(env: NodeJS.ProcessEnv = process.env): TuiInputHistorySettings {
  let settings: TuiInputHistorySettings = {};
  try {
    const configPath = path.join(connectHomeDir(env), "config.json");
    if (existsSync(configPath)) {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const root = parsed as Record<string, unknown>;
        const chat = root.chat !== null && typeof root.chat === "object" && !Array.isArray(root.chat)
          ? root.chat as Record<string, unknown>
          : root;
        const raw = chat.inputHistory;
        const input = raw !== null && typeof raw === "object" && !Array.isArray(raw)
          ? raw as Record<string, unknown>
          : undefined;
        const retention = parseRetention(input?.retention ?? raw);
        settings = {
          ...(retention !== undefined ? { retention } : {}),
          ...(typeof input?.maskSecrets === "boolean" ? { maskSecrets: input.maskSecrets } : {})
        };
      }
    }
  } catch {
    // A malformed preference must not prevent chat from starting; the safe defaults remain active.
  }
  const envRetention = env.OMEGA_CHAT_INPUT_HISTORY_RETENTION ?? env.OMEGA_CHAT_INPUT_HISTORY;
  const retention = parseRetention(envRetention);
  const envMask = env.OMEGA_CHAT_INPUT_HISTORY_MASK_SECRETS;
  return {
    ...settings,
    ...(retention !== undefined ? { retention } : {}),
    ...(envMask !== undefined && /^(?:0|false|off|no)$/iu.test(envMask) ? { maskSecrets: false } :
      envMask !== undefined && /^(?:1|true|on|yes)$/iu.test(envMask) ? { maskSecrets: true } : {})
  };
}

function effectiveCap(cap: number, retention: TuiInputHistoryRetention | undefined): number {
  if (retention?.mode === "off") return 0;
  if (retention?.mode === "count") return Math.min(cap, retention.value);
  return cap;
}

function maskHistoryText(text: string, maskSecrets: boolean): string {
  if (!maskSecrets) return text;
  try {
    return withoutKeys(text);
  } catch {
    return ""; // nothing is stored
  }
}

/** What the entries of `lines` can say, to compare with {@link sameLine} of an entry. */
function savedTexts(lines: readonly string[], maskSecrets: boolean): ReadonlySet<string> {
  return new Set(lines.flatMap((line) => [line, maskHistoryText(line, maskSecrets)]).filter((line) => line.length > 0).map(sameLine));
}

function recordLine(record: InputHistoryRecord, includeTimestamp: boolean): string {
  return `${JSON.stringify({
    ...(includeTimestamp && record.at !== undefined ? { at: record.at } : {}),
    text: record.text,
    ...(record.sessions !== undefined ? { session: record.sessions.length === 1 ? record.sessions[0] : record.sessions } : {})
  })}\n`;
}

function recordsText(records: readonly InputHistoryRecord[], includeTimestamps: boolean): string {
  return records.map((record) => recordLine(record, includeTimestamps)).join("");
}

function parseRecords(
  raw: string,
  cap: number,
  maxEntryBytes: number,
  maskSecrets: boolean,
  retention: TuiInputHistoryRetention | undefined,
  now: number
): readonly InputHistoryRecord[] {
  const out: InputHistoryRecord[] = [];
  const cutoff = retention?.mode === "days" ? now - retention.value * DAY_MS : undefined;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const record = parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
      const rawText = record?.text;
      if (typeof rawText !== "string" || rawText.length === 0 || Buffer.byteLength(rawText, "utf8") > maxEntryBytes) continue;
      const at = typeof record?.at === "string" && Number.isFinite(Date.parse(record.at)) ? record.at : undefined;
      if (cutoff !== undefined && at !== undefined && Date.parse(at) < cutoff) continue;
      const text = maskHistoryText(rawText, maskSecrets);
      if (text.length === 0 || Buffer.byteLength(text, "utf8") > maxEntryBytes) continue;
      const sessions = sessionsOf(record?.session), previous = out.at(-1);
      if (text === previous?.text) {
        out[out.length - 1] = { ...previous, ...withSessions([...(previous.sessions ?? []), ...sessions]) };
        continue;
      }
      out.push({ text, ...(at !== undefined ? { at } : {}), ...withSessions(sessions) });
    } catch {
      // skip the corrupt line
    }
  }
  const limit = effectiveCap(cap, retention);
  return limit > 0 ? out.slice(-limit) : [];
}

function sessionsOf(value: unknown): readonly string[] {
  return (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === "string" && id.length > 0);
}

function withSessions(ids: readonly string[]): { readonly sessions?: readonly string[] } {
  return ids.length > 0 ? { sessions: [...new Set(ids)] } : {};
}

/**
 * Parse a JSONL body into history entries (pure). A corrupt line loses ONE entry; consecutive
 * duplicates collapse; entries over the per-entry byte cap are skipped; only the newest `cap`
 * entries survive. This compatibility helper deliberately does not mask or apply age settings.
 */
export function parseInputHistoryJsonl(
  raw: string,
  cap = INPUT_HISTORY_CAP,
  maxEntryBytes = INPUT_HISTORY_MAX_ENTRY_BYTES
): readonly string[] {
  return parseRecords(raw, cap, maxEntryBytes, false, undefined, Date.now()).map((record) => record.text);
}

/** The durable store. Writes that replace history use a temp file + rename, so concurrent chats never resurrect stale snapshots. */
export function fileTuiInputHistoryStore(
  filePath = tuiInputHistoryFilePath(),
  cap = INPUT_HISTORY_CAP,
  maxEntryBytes = INPUT_HISTORY_MAX_ENTRY_BYTES,
  maxFileBytes = INPUT_HISTORY_MAX_FILE_BYTES,
  suppliedSettings?: TuiInputHistorySettings
): TuiInputHistoryStore {
  const settings = suppliedSettings ?? {};
  const retention = settings.retention;
  const maskSecrets = settings.maskSecrets !== false;
  const now = settings.now ?? Date.now;
  const configuredCap = effectiveCap(cap, retention);
  let last: string | undefined;
  /** The sessions the newest line names already. */
  let lastSessions: readonly string[] = [];
  let primed = false;
  let lineCount = 0;
  let byteCount = 0;

  const writeRecords = (records: readonly InputHistoryRecord[], compact = false): boolean => {
    try {
      ensurePrivateOmegaDir(path.dirname(filePath));
      const includeTimestamps = !compact || retention?.mode === "days";
      let kept = [...records].slice(-configuredCap);
      let text = recordsText(kept, includeTimestamps);
      if (Buffer.byteLength(text, "utf8") > maxFileBytes) {
        const newestFirst: InputHistoryRecord[] = [];
        let bytes = 0;
        for (let index = kept.length - 1; index >= 0; index -= 1) {
          const line = recordLine(kept[index]!, includeTimestamps);
          const size = Buffer.byteLength(line, "utf8");
          if (bytes + size > maxFileBytes) break;
          newestFirst.push(kept[index]!);
          bytes += size;
        }
        kept = newestFirst.reverse();
        text = recordsText(kept, includeTimestamps);
      }
      const temporary = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
      writeFileSync(temporary, text, { mode: 0o600 });
      renameSync(temporary, filePath);
      lineCount = kept.length;
      byteCount = Buffer.byteLength(text, "utf8");
      return true;
    } catch {
      return false;
    }
  };

  const readRecords = (): { readonly records: readonly InputHistoryRecord[]; readonly raw: string; readonly readable: boolean } => {
    try {
      if (!existsSync(filePath)) return { records: [], raw: "", readable: true };
      const raw = readFileSync(filePath, "utf8");
      const records = parseRecords(raw, cap, maxEntryBytes, maskSecrets, retention, now());
      return { records, raw, readable: true };
    } catch {
      return { records: [], raw: "", readable: false };
    }
  };

  const loadRecords = (): readonly InputHistoryRecord[] => {
    if (retention?.mode === "off") {
      writeRecords([]);
      lineCount = 0;
      byteCount = 0;
      last = undefined;
      primed = true;
      return [];
    }
    const current = readRecords();
    if (current.readable) {
      const normalized = recordsText(current.records, true);
      if (normalized !== current.raw) writeRecords(current.records);
      lineCount = current.records.length;
      byteCount = Buffer.byteLength(normalized, "utf8");
    }
    return current.records;
  };
  const prime = (): readonly string[] => {
    const records = loadRecords();
    last = records.at(-1)?.text;
    lastSessions = records.at(-1)?.sessions ?? [];
    primed = true;
    return records.map((record) => record.text);
  };
  const compactIfNeeded = (): void => {
    if (lineCount > configuredCap + COMPACT_SLACK || byteCount > maxFileBytes || retention?.mode === "days") {
      const records = loadRecords();
      writeRecords(records, true);
    }
  };

  return {
    persistent: true,
    load: prime,
    append: (line, sessionId) => {
      if (retention?.mode === "off" || line.length === 0 || Buffer.byteLength(line, "utf8") > maxEntryBytes) return;
      const text = maskHistoryText(line, maskSecrets);
      if (text.length === 0 || Buffer.byteLength(text, "utf8") > maxEntryBytes) return;
      if (!primed) prime();
      const sessions = sessionsOf(sessionId);
      if (text === last && sessions.every((id) => lastSessions.includes(id))) return;
      try {
        ensurePrivateOmegaDir(path.dirname(filePath));
        const record = { at: new Date(now()).toISOString(), text, ...withSessions(sessions) } satisfies InputHistoryRecord;
        const serialized = recordLine(record, true);
        appendFileSync(filePath, serialized, { mode: 0o600 });
        lastSessions = text === last ? [...lastSessions, ...sessions] : sessions;
        last = text;
        lineCount += 1;
        byteCount += Buffer.byteLength(serialized, "utf8");
        compactIfNeeded();
      } catch {
        // fail-soft: in-session history keeps working; only durability is lost
      }
    },
    removeAt: (index) => {
      if (retention?.mode === "off" || !Number.isSafeInteger(index) || index < 0) return false;
      const records = loadRecords();
      if (index >= records.length) return false;
      const next = records.filter((_record, recordIndex) => recordIndex !== index);
      const saved = writeRecords(next);
      if (saved) {
        last = next.at(-1)?.text;
        lastSessions = next.at(-1)?.sessions ?? [];
        primed = true;
      }
      return saved;
    },
    removeLast: (line) => {
      if (retention?.mode === "off" || line.length === 0) return false;
      const matches = new Set([line, maskHistoryText(line, maskSecrets)]);
      const records = loadRecords();
      let index = records.length - 1;
      while (index >= 0 && !matches.has(records[index]!.text)) index -= 1;
      if (index < 0) return false;
      const next = records.filter((_record, recordIndex) => recordIndex !== index);
      const saved = writeRecords(next);
      if (saved) {
        last = next.at(-1)?.text;
        lastSessions = next.at(-1)?.sessions ?? [];
        primed = true;
      }
      return saved;
    },
    clear: () => {
      const saved = writeRecords([]);
      if (saved) {
        last = undefined;
        lastSessions = [];
        lineCount = 0;
        byteCount = 0;
        primed = true;
      }
      return saved;
    },
    remove: (lines, sessionIds = []) => {
      const texts = savedTexts(lines, maskSecrets);
      const sessions = new Set(sessionIds);
      if (texts.size === 0 && sessions.size === 0) return 0;
      const rest = (record: InputHistoryRecord): InputHistoryRecord | undefined => withoutSessions(record, sessions, texts);
      if (!readRecords().readable) return false;
      const records = loadRecords();
      const next = records.flatMap((record) => rest(record) ?? []);
      if (next.length === records.length && next.every((record, index) => record === records[index])) return 0;
      if (!writeRecords(next)) return false;
      last = next.at(-1)?.text;
      lastSessions = next.at(-1)?.sessions ?? [];
      primed = true;
      const left = readRecords();
      return left.readable && left.records.every((record) => rest(record) === record) ? records.length - next.length : false;
    },
    unattributedSince: (since, undated) => unattributed(readRecords().records, since, undated)
  };
}

/** Session-only store (bare mounts / tests) — same contract, nothing touches the disk. */
export function memoryTuiInputHistoryStore(
  initial: readonly string[] = [],
  cap = INPUT_HISTORY_CAP,
  maxEntryBytes = INPUT_HISTORY_MAX_ENTRY_BYTES,
  suppliedSettings?: TuiInputHistorySettings
): TuiInputHistoryStore {
  const settings = suppliedSettings ?? {};
  const retention = settings.retention;
  const maskSecrets = settings.maskSecrets !== false;
  const configuredCap = effectiveCap(cap, retention);
  let entries: readonly InputHistoryRecord[] = retention?.mode === "off" ? [] : initial
    .map((text) => maskHistoryText(text, maskSecrets))
    .filter((text, i, values) => text.length > 0 && text !== values[i - 1] && Buffer.byteLength(text, "utf8") <= maxEntryBytes)
    .slice(-configuredCap)
    .map((text) => ({ text }));
  return {
    persistent: false,
    load: () => entries.map(({ text }) => text),
    append: (line, sessionId) => {
      if (retention?.mode === "off") return;
      const text = maskHistoryText(line, maskSecrets), previous = entries.at(-1);
      if (text.length === 0 || Buffer.byteLength(text, "utf8") > maxEntryBytes) return;
      const repeated = text === previous?.text;
      const sessions = withSessions([...(repeated ? previous.sessions ?? [] : []), ...sessionsOf(sessionId)]);
      entries = [...(repeated ? entries.slice(0, -1) : entries), { text, ...sessions }].slice(-configuredCap);
    },
    removeAt: (index) => {
      if (index < 0 || index >= entries.length) return false;
      entries = entries.filter((_entry, entryIndex) => entryIndex !== index);
      return true;
    },
    removeLast: (line) => {
      const matches = new Set([line, maskHistoryText(line, maskSecrets)]);
      let index = line.length === 0 ? -1 : entries.length - 1;
      while (index >= 0 && !matches.has(entries[index]!.text)) index -= 1;
      if (index < 0) return false;
      entries = entries.filter((_entry, entryIndex) => entryIndex !== index);
      return true;
    },
    clear: () => {
      const changed = entries.length > 0;
      entries = [];
      return changed;
    },
    remove: (lines, sessionIds = []) => {
      const doomed = savedTexts(lines, maskSecrets);
      const before = entries.length, sessions = new Set(sessionIds);
      entries = entries.flatMap((entry) => withoutSessions(entry, sessions, doomed) ?? []);
      return before - entries.length;
    },
    unattributedSince: (since, undated) => unattributed(entries, since, undated)
  };
}

/** What an entry is without `gone`: itself, the entry of the other sessions that typed it, or nothing. Only an entry that names no session goes by its text. */
function withoutSessions(record: InputHistoryRecord, gone: ReadonlySet<string>, texts: ReadonlySet<string>): InputHistoryRecord | undefined {
  if (record.sessions === undefined) return texts.has(sameLine(record.text)) ? undefined : record;
  const others = record.sessions.filter((id) => !gone.has(id));
  if (others.length === record.sessions.length) return record;
  return others.length === 0 ? undefined : { ...record, sessions: others };
}

function unattributed(records: readonly InputHistoryRecord[], since: string | undefined, undated: boolean): number {
  const start = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
  return records.filter((record) => record.sessions === undefined && (record.at === undefined ? undated : !(Date.parse(record.at) < start))).length;
}

/** A session whose prompts leave the prompt history with it. */
export interface DeletedPromptSession {
  readonly id: string;
  /** The id of its saved record: what its prompts and its draft are kept under. */
  readonly recordId: string;
  readonly createdAt?: string;
  /** The prompts its transcript still holds. */
  readonly prompts: readonly string[];
  /** Its transcript starts with a summary: older prompts are found only by the session they name. */
  readonly compacted: boolean;
}

export interface PromptRemoval {
  /** The file could not be read or changed, or still held one of the prompts when it was read again. */
  readonly promptsKept: boolean;
  /** Entries that can be from one of these: they name no session (an earlier Omega saved them), or another one with the same words. */
  readonly promptsUnattributed: number;
  /** One of the sessions was compacted, so an unattributed prompt of it was not found by its text. */
  readonly incomplete: boolean;
  /** The lines that are gone from the file. */
  readonly removed: readonly string[];
}

/** Takes the prompts of `sessions` out of the durable history, with the user's own history settings, and their unsent drafts away. */
export function removeSessionPrompts(sessions: readonly DeletedPromptSession[], env: NodeJS.ProcessEnv = process.env): PromptRemoval {
  const settings = readTuiInputHistorySettings(env);
  const store = fileTuiInputHistoryStore(tuiInputHistoryFilePath(env), undefined, undefined, undefined, settings);
  const before = store.load();
  const drafts = fileComposerDraftStore(env);
  const ids = sessions.map(({ recordId }) => recordId), prompts = sessions.flatMap((session) => session.prompts);
  for (const id of ids) drafts.clear(id);
  const changed = store.remove(prompts, ids) !== false;
  const promptsKept = !changed || ids.some((id) => existsSync(tuiComposerDraftFilePath(id, env)));
  const lines = store.load(), left = new Set(lines);
  const created = sessions.map(({ createdAt }) => createdAt).sort();
  const compacted = sessions.some((session) => session.compacted);
  const nameless = sessions.length === 0 ? 0 : store.unattributedSince(created.includes(undefined) ? undefined : created[0], compacted);
  // What is left with the words of a deleted prompt was typed in another session: a fork or an earlier record of this one, or an unrelated chat.
  const words = savedTexts(prompts, settings.maskSecrets !== false);
  const typedElsewhere = changed ? lines.filter((line) => words.has(sameLine(line))).length : 0;
  return { promptsKept, promptsUnattributed: nameless + typedElsewhere, incomplete: compacted && nameless > 0, removed: before.filter((line) => !left.has(line)) };
}

/** What a receipt says about {@link PromptRemoval.promptsUnattributed}. */
export function unattributedPromptsLine(count: number): string {
  return `${count} prompt${count === 1 ? "" : "s"} in the prompt history name${count === 1 ? "s" : ""} no session, or another one, and may be from what was deleted: /history prompts lists the prompt history, /history prompts --clear empties it.`;
}
