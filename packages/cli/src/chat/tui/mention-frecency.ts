import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";
import { ensurePrivateOmegaDir } from "../omega-dir.js";

/**
 * Lightweight `@`-mention frecency store (adopted from OpenCode `prompt/frecency.tsx`).
 *
 * Score formula: `score = freq / (1 + ageDays)`, where `ageDays = max(0, (nowMs - lastUsedAt) / 86_400_000)`.
 * Persisted atomically under `~/.omega/state/frecency.jsonl` (or `$OMEGA_HOME/state/frecency.jsonl`),
 * capped at {@link MENTION_FRECENCY_MAX_ENTRIES} entries. Fail-soft on all disk errors.
 */

export const MENTION_FRECENCY_MAX_ENTRIES = 1_000;
export const MENTION_FRECENCY_DIR_NAME = "state";
export const MENTION_FRECENCY_FILE_NAME = "frecency.jsonl";
const MS_PER_DAY = 86_400_000;
const MAX_KEY_LENGTH = 512;

export type MentionFrecencyKind = "file" | "skill" | "agent";

export interface MentionFrecencyEntry {
  readonly key: string;
  readonly kind: MentionFrecencyKind;
  readonly freq: number;
  readonly lastUsedAt: number;
}

export interface MentionFrecencyStore {
  /** Record a mention usage (increments `freq`, updates `lastUsedAt`, enforces cap, persists atomically). */
  readonly record: (
    key: string,
    kind?: MentionFrecencyKind,
    nowMs?: number,
  ) => MentionFrecencyEntry | undefined;
  /** Compute `freq / (1 + ageDays)` for `key` (returns `0` when unseen). */
  readonly score: (key: string, nowMs?: number) => number;
  /** Return the stored record for `key`, if any. */
  readonly get: (key: string) => MentionFrecencyEntry | undefined;
  /** Return top entries sorted by descending frecency score. */
  readonly top: (
    limit?: number,
    kind?: MentionFrecencyKind,
    nowMs?: number,
  ) => readonly MentionFrecencyEntry[];
  /** Return all stored entries (copy). */
  readonly entries: () => readonly MentionFrecencyEntry[];
  /** Sort candidate keys by descending frecency score (stable tie-break by original order). */
  readonly rankKeys: (keys: readonly string[], nowMs?: number) => readonly string[];
  /** Persist current entries atomically to disk (no-op for memory-only stores). */
  readonly flush: () => void;
}

export interface CreateMentionFrecencyStoreOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly filePath?: string;
  readonly memoryOnly?: boolean;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

/** Exact file path under the Omega home: `~/.omega/state/frecency.jsonl`. */
export function mentionFrecencyFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), MENTION_FRECENCY_DIR_NAME, MENTION_FRECENCY_FILE_NAME);
}

/** Normalize a mention key (`@src/app.ts` or `src/app.ts` -> `src/app.ts`). */
export function normalizeFrecencyKey(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^@+/u, "").replace(/\\/g, "/");
  if (trimmed.length === 0 || trimmed.length > MAX_KEY_LENGTH) {
    return undefined;
  }
  if (/[\x00-\x1f\x7f]/u.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/** Core OpenCode frecency formula: `freq / (1 + ageDays)`. */
export function frecencyScore(freq: number, lastUsedAt: number, nowMs = Date.now()): number {
  if (!Number.isFinite(freq) || freq <= 0 || !Number.isFinite(lastUsedAt)) {
    return 0;
  }
  const ageDays = Math.max(0, (nowMs - lastUsedAt) / MS_PER_DAY);
  return freq / (1 + ageDays);
}

function isKind(value: unknown): value is MentionFrecencyKind {
  return value === "file" || value === "skill" || value === "agent";
}

function parseEntryLine(line: string): MentionFrecencyEntry | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== "object") {
      return undefined;
    }
    const key = typeof parsed.key === "string" ? normalizeFrecencyKey(parsed.key) : undefined;
    const freq =
      typeof parsed.freq === "number" && Number.isFinite(parsed.freq) && parsed.freq > 0
        ? Math.floor(parsed.freq)
        : undefined;
    const lastUsedAt =
      typeof parsed.lastUsedAt === "number" &&
      Number.isFinite(parsed.lastUsedAt) &&
      parsed.lastUsedAt >= 0
        ? parsed.lastUsedAt
        : undefined;
    if (key === undefined || freq === undefined || lastUsedAt === undefined) {
      return undefined;
    }
    const kind: MentionFrecencyKind = isKind(parsed.kind) ? parsed.kind : "file";
    return { key, kind, freq, lastUsedAt };
  } catch {
    return undefined;
  }
}

function readEntriesFromFile(file: string): Map<string, MentionFrecencyEntry> {
  const map = new Map<string, MentionFrecencyEntry>();
  try {
    const raw = readFileSync(file, "utf8");
    for (const line of raw.split("\n")) {
      const entry = parseEntryLine(line);
      if (entry === undefined) continue;
      const existing = map.get(entry.key);
      if (existing === undefined || entry.lastUsedAt >= existing.lastUsedAt) {
        map.set(entry.key, entry);
      }
    }
  } catch {
    // Missing or unreadable file starts empty (fail-soft).
  }
  return map;
}

function pruneMapToCap(map: Map<string, MentionFrecencyEntry>, cap: number, nowMs: number): void {
  if (map.size <= cap) {
    return;
  }
  const ranked = [...map.values()].sort((left, right) => {
    const diff =
      frecencyScore(right.freq, right.lastUsedAt, nowMs) -
      frecencyScore(left.freq, left.lastUsedAt, nowMs);
    if (diff !== 0) return diff;
    if (right.lastUsedAt !== left.lastUsedAt) return right.lastUsedAt - left.lastUsedAt;
    return left.key.localeCompare(right.key);
  });
  map.clear();
  for (const entry of ranked.slice(0, cap)) {
    map.set(entry.key, entry);
  }
}

function writeEntriesAtomically(
  file: string,
  map: ReadonlyMap<string, MentionFrecencyEntry>,
): void {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    ensurePrivateOmegaDir(path.dirname(file));
    const lines = [...map.values()].map((entry) => JSON.stringify(entry));
    const payload = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    writeFileSync(temp, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, file);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* fail-soft */
    }
  }
}

export function createMentionFrecencyStore(
  options: CreateMentionFrecencyStoreOptions = {},
): MentionFrecencyStore {
  const now = options.now ?? (() => Date.now());
  const cap = Math.max(
    1,
    Math.min(
      MENTION_FRECENCY_MAX_ENTRIES,
      Math.floor(options.maxEntries ?? MENTION_FRECENCY_MAX_ENTRIES),
    ),
  );
  const file =
    options.memoryOnly === true
      ? undefined
      : (options.filePath ?? mentionFrecencyFilePath(options.env));
  const map =
    file === undefined ? new Map<string, MentionFrecencyEntry>() : readEntriesFromFile(file);
  if (map.size > cap) {
    pruneMapToCap(map, cap, now());
  }

  const flush = (): void => {
    if (file === undefined) return;
    writeEntriesAtomically(file, map);
  };

  const score = (key: string, nowMs = now()): number => {
    const normalized = normalizeFrecencyKey(key);
    if (normalized === undefined) return 0;
    const entry = map.get(normalized);
    return entry === undefined ? 0 : frecencyScore(entry.freq, entry.lastUsedAt, nowMs);
  };

  return {
    record(key, kind = "file", nowMs = now()) {
      const normalized = normalizeFrecencyKey(key);
      if (normalized === undefined) return undefined;
      const existing = map.get(normalized);
      const next: MentionFrecencyEntry = {
        key: normalized,
        kind: existing !== undefined && kind === "file" ? existing.kind : kind,
        freq: (existing?.freq ?? 0) + 1,
        lastUsedAt: nowMs,
      };
      map.set(normalized, next);
      if (map.size > cap) {
        pruneMapToCap(map, cap, nowMs);
      }
      flush();
      return next;
    },
    score,
    get(key) {
      const normalized = normalizeFrecencyKey(key);
      return normalized === undefined ? undefined : map.get(normalized);
    },
    top(limit = 20, kind, nowMs = now()) {
      const bounded = Math.max(0, Math.floor(limit));
      return [...map.values()]
        .filter((entry) => kind === undefined || entry.kind === kind)
        .sort((left, right) => {
          const diff =
            frecencyScore(right.freq, right.lastUsedAt, nowMs) -
            frecencyScore(left.freq, left.lastUsedAt, nowMs);
          if (diff !== 0) return diff;
          if (right.lastUsedAt !== left.lastUsedAt) return right.lastUsedAt - left.lastUsedAt;
          return left.key.localeCompare(right.key);
        })
        .slice(0, bounded);
    },
    entries() {
      return [...map.values()];
    },
    rankKeys(keys, nowMs = now()) {
      return keys
        .map((key, index) => ({ key, index, score: score(key, nowMs) }))
        .sort((left, right) =>
          right.score !== left.score ? right.score - left.score : left.index - right.index,
        )
        .map((item) => item.key);
    },
    flush,
  };
}
