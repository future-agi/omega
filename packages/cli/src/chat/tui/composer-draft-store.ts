import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensurePrivateOmegaDir } from "../omega-dir.js";
import type { ComposerDraft } from "./composer-draft.js";
import type { CollapsedPaste } from "./paste-collapse.js";
import { draftHoldsKey } from "../typed-keys.js";
import { draftFilePath } from "./draft-files.js";

/** Keep a crash-safe, bounded copy of the line the operator has not submitted yet. */
export const COMPOSER_DRAFT_MAX_BYTES = 1_048_576;

export interface ComposerDraftStore {
  readonly load: (sessionId: string) => ComposerDraft | undefined;
  readonly save: (sessionId: string, draft: ComposerDraft) => void;
  readonly clear: (sessionId: string) => void;
  /** Saves at once what waits to be saved. */
  readonly flush?: () => void;
}

/** A draft with a key in it is in memory only. */
const isNotSaved = (draft: ComposerDraft): boolean => isEmpty(draft) || draftHoldsKey(draft);

/** Nothing to keep: such a draft is not saved, and one saved by an earlier version counts as none. */
function isEmpty(draft: ComposerDraft): boolean {
  return draft.text === "" && !draft.held && draft.boundary === undefined && draft.pastes.length === 0;
}

/** The file of the message that was typed in a session and not sent. */
export const tuiComposerDraftFilePath = draftFilePath;

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseDraft(raw: string): ComposerDraft | undefined {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value === null || typeof value !== "object" || typeof value.text !== "string")
      return undefined;
    const pastes = Array.isArray(value.pastes)
      ? value.pastes.flatMap((entry): CollapsedPaste[] => {
          if (entry === null || typeof entry !== "object") return [];
          const item = entry as Record<string, unknown>;
          return typeof item.placeholder === "string" && typeof item.payload === "string"
            ? [{ placeholder: item.placeholder, payload: item.payload }]
            : [];
        })
      : [];
    const held = stringOrUndefined(value.held);
    const boundary = stringOrUndefined(value.boundary);
    return {
      text: value.text,
      ...(held !== undefined ? { held } : {}),
      ...(boundary !== undefined ? { boundary } : {}),
      pastes,
    };
  } catch {
    return undefined;
  }
}

function bodyOf({ text, held, boundary, pastes }: ComposerDraft): string {
  return JSON.stringify({
    text,
    ...(held !== undefined ? { held } : {}),
    ...(boundary !== undefined ? { boundary } : {}),
    pastes,
  });
}

export function fileComposerDraftStore(
  env: NodeJS.ProcessEnv = process.env,
  maxBytes = COMPOSER_DRAFT_MAX_BYTES,
): ComposerDraftStore {
  const fileFor = (sessionId: string): string => tuiComposerDraftFilePath(sessionId, env);
  const clear = (sessionId: string): void => {
    try {
      rmSync(fileFor(sessionId), { force: true });
    } catch {
      /* fail-soft */
    }
  };
  return {
    load: (sessionId) => {
      try {
        const file = fileFor(sessionId);
        const raw = readFileSync(file, "utf8");
        if (Buffer.byteLength(raw, "utf8") > maxBytes) return undefined;
        const draft = parseDraft(raw);
        if (draft === undefined || isEmpty(draft)) return undefined;
        if (draftHoldsKey(draft)) clear(sessionId); // of an earlier version: the box has it once more
        return draft;
      } catch {
        return undefined;
      }
    },
    save: (sessionId, draft) => {
      if (isNotSaved(draft)) return clear(sessionId);
      const file = fileFor(sessionId);
      const body = bodyOf(draft);
      if (Buffer.byteLength(body, "utf8") > maxBytes) return;
      try {
        ensurePrivateOmegaDir(path.dirname(file));
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, `${body}\n`, { encoding: "utf8", mode: 0o600 });
        // A same-directory rename makes a complete draft visible after a crash, never a partial JSON.
        renameSync(temporary, file);
      } catch {
        try {
          rmSync(`${file}.${process.pid}.tmp`, { force: true });
        } catch {
          /* fail-soft */
        }
      }
    },
    clear,
  };
}

/** Test and embedded surfaces can opt into the same behavior without touching disk. */
export function memoryComposerDraftStore(
  initial: ReadonlyMap<string, ComposerDraft> = new Map(),
): ComposerDraftStore {
  const drafts = new Map(initial);
  return {
    load: (sessionId) => {
      const draft = drafts.get(sessionId);
      return draft === undefined || isEmpty(draft) ? undefined : draft;
    },
    save: (sessionId, draft) => {
      if (isEmpty(draft)) drafts.delete(sessionId);
      else drafts.set(sessionId, draft);
    },
    clear: (sessionId) => drafts.delete(sessionId),
  };
}

/** What was typed last is in memory only for this long, and as long as the disk takes. */
const SAVE_AFTER_MS = 250;
const NOTHING: ComposerDraft = { text: "", pastes: [] };

/** The stores with a draft that is not on the disk yet. */
const unsaved = new Set<() => void>();
let isExitWatched = false;

/**
 * {@link fileComposerDraftStore} for a box in which somebody types: no key waits for the disk. A draft is saved a quarter
 * of a second after the first change, one at a time, and at once when the program ends. A chat that is killed loses no
 * more than that.
 */
export function backgroundComposerDraftStore(
  env: NodeJS.ProcessEnv = process.env,
  maxBytes = COMPOSER_DRAFT_MAX_BYTES,
): ComposerDraftStore {
  const files = fileComposerDraftStore(env, maxBytes);
  const waiting = new Map<string, ComposerDraft>();
  let writing: { readonly sessionId: string; readonly draft: ComposerDraft } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** One name for each session: what a killed chat left there goes with the next draft. */
  const unfinishedOf = (sessionId: string): string => `${tuiComposerDraftFilePath(sessionId, env)}.tmp`;

  const write = async (mine: NonNullable<typeof writing>): Promise<void> => {
    const { sessionId, draft } = mine;
    const file = tuiComposerDraftFilePath(sessionId, env);
    const unfinished = unfinishedOf(sessionId);
    if (isNotSaved(draft)) {
      await Promise.all([file, unfinished].map((place) => rm(place, { force: true })));
      return;
    }
    const body = bodyOf(draft);
    if (Buffer.byteLength(body, "utf8") > maxBytes) return;
    const folder = path.dirname(file);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const { mode, uid } = await lstat(folder);
    if ((mode & 0o077) !== 0 && uid === process.getuid?.()) await chmod(folder, 0o700);
    await writeFile(unfinished, `${body}\n`, { mode: 0o600 });
    if (writing === mine) await rename(unfinished, file);
    else await rm(unfinished, { force: true }); // `flush` has saved it, or something newer
  };
  const arm = (): void => {
    if (timer !== undefined || writing !== undefined || waiting.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      const [next] = waiting;
      if (next === undefined) return;
      const [sessionId, draft] = next;
      waiting.delete(sessionId);
      const mine = { sessionId, draft };
      writing = mine;
      void write(mine)
        .catch(() => undefined) // fail-soft
        .then(() => {
          if (writing !== mine) return;
          writing = undefined;
          if (waiting.size === 0) unsaved.delete(flush);
          arm();
        });
    }, SAVE_AFTER_MS);
    timer.unref();
  };
  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    const left = new Map(waiting);
    if (writing !== undefined) {
      // It may be half done, and must not come after what is saved here.
      if (!left.has(writing.sessionId)) left.set(writing.sessionId, writing.draft);
      try {
        rmSync(unfinishedOf(writing.sessionId), { force: true });
      } catch {
        /* fail-soft */
      }
    }
    waiting.clear();
    writing = undefined;
    unsaved.delete(flush);
    for (const [sessionId, draft] of left) files.save(sessionId, draft);
  };
  const save = (sessionId: string, draft: ComposerDraft): void => {
    waiting.set(sessionId, draft);
    unsaved.add(flush);
    if (!isExitWatched) {
      isExitWatched = true;
      process.on("exit", () => {
        for (const saveNow of [...unsaved]) saveNow();
      });
    }
    arm();
  };
  return {
    load: (sessionId) => {
      const own = writing?.sessionId === sessionId ? writing.draft : undefined;
      const draft = waiting.get(sessionId) ?? own;
      if (draft === undefined) return files.load(sessionId);
      return isEmpty(draft) ? undefined : draft;
    },
    save,
    clear: (sessionId) => save(sessionId, NOTHING),
    flush,
  };
}

/**
 * Per-session in-memory draft snapshot with cursor offset + consume-on-take semantics
 * (adopted from OpenCode `draft-stash.ts` + PR `#67988` first-nonblank-line stash titles +
 * Claude Code `Ctrl+S` prompt stash stack).
 */
export interface DraftSnapshot {
  readonly text: string;
  readonly cursor: number;
  readonly pastes: readonly CollapsedPaste[];
  readonly held?: string;
  readonly boundary?: string;
  readonly stashedAt?: number;
}

export interface PromptStashEntry {
  readonly id: number;
  readonly title: string;
  readonly snapshot: DraftSnapshot;
  readonly stashedAt: number;
}

export const PROMPT_STASH_MAX_ENTRIES = 20;
const DEFAULT_STASH_SESSION = "__default__";

export interface SessionDraftStash {
  /** Save the unsent draft for `sessionId` (clears entry if empty). */
  readonly stashSession: (sessionId: string, snapshot: DraftSnapshot) => void;
  /**
   * Consume-on-take restore for `sessionId`: returns the stashed draft and removes it from the map
   * so stale snapshots can never shadow fresh typing after switching sessions.
   */
  readonly takeSession: (sessionId: string) => DraftSnapshot | undefined;
  /** Non-consuming read of the stashed draft for `sessionId`. */
  readonly peekSession: (sessionId: string) => DraftSnapshot | undefined;
  readonly hasSession: (sessionId: string) => boolean;
  readonly clearSession: (sessionId: string) => void;
  readonly sessionIds: () => readonly string[];
  /** Push the current composer draft onto the prompt stash stack (`Ctrl+S` stash helper). */
  readonly pushPromptStash: (snapshot: DraftSnapshot, sessionId?: string) => PromptStashEntry | undefined;
  /** Pop the newest stashed prompt back into the composer (`Ctrl+S` pop helper). */
  readonly popPromptStash: (sessionId?: string) => PromptStashEntry | undefined;
  /** Inspect the top of the prompt stash stack without popping it. */
  readonly peekPromptStash: (sessionId?: string) => PromptStashEntry | undefined;
  /** List all stashed prompts (newest first) for `sessionId`. */
  readonly listPromptStash: (sessionId?: string) => readonly PromptStashEntry[];
  readonly clearPromptStash: (sessionId?: string) => void;
}

function isEmptySnapshot(snapshot: DraftSnapshot): boolean {
  return (
    snapshot.text === "" &&
    (snapshot.held === undefined || snapshot.held === "") &&
    snapshot.boundary === undefined &&
    snapshot.pastes.length === 0
  );
}

function cloneSnapshot(snapshot: DraftSnapshot, nowMs: number): DraftSnapshot {
  const clampedCursor = Math.max(0, Math.min(snapshot.text.length, Math.floor(snapshot.cursor)));
  return {
    text: snapshot.text,
    cursor: clampedCursor,
    pastes: snapshot.pastes.map((paste) => ({ placeholder: paste.placeholder, payload: paste.payload })),
    ...(snapshot.held !== undefined ? { held: snapshot.held } : {}),
    ...(snapshot.boundary !== undefined ? { boundary: snapshot.boundary } : {}),
    stashedAt: snapshot.stashedAt ?? nowMs,
  };
}

/** Title a stash entry by its first nonblank line (OpenCode PR `#67988`). */
export function promptStashTitle(text: string, maxLen = 60): string {
  const first = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "(empty draft)";
  if (first.length <= maxLen) return first;
  return `${first.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Create a per-session draft stash (`Map<string, DraftSnapshot>`) with consume-on-take semantics
 * plus a bounded per-session prompt stash stack for `Ctrl+S` stash/pop workflows.
 */
export function createSessionDraftStash(options: {
  readonly now?: () => number;
  readonly maxPromptStash?: number;
} = {}): SessionDraftStash {
  const now = options.now ?? (() => Date.now());
  const maxStash = Math.max(1, Math.floor(options.maxPromptStash ?? PROMPT_STASH_MAX_ENTRIES));
  const bySession = new Map<string, DraftSnapshot>();
  const stacks = new Map<string, PromptStashEntry[]>();
  let nextStashId = 1;

  const stackFor = (sessionId: string): PromptStashEntry[] => {
    const key = sessionId.trim() || DEFAULT_STASH_SESSION;
    let stack = stacks.get(key);
    if (stack === undefined) {
      stack = [];
      stacks.set(key, stack);
    }
    return stack;
  };

  return {
    stashSession(sessionId, snapshot) {
      if (isEmptySnapshot(snapshot)) {
        bySession.delete(sessionId);
        return;
      }
      bySession.set(sessionId, cloneSnapshot(snapshot, now()));
    },
    takeSession(sessionId) {
      const found = bySession.get(sessionId);
      if (found === undefined) return undefined;
      bySession.delete(sessionId);
      return found;
    },
    peekSession(sessionId) {
      return bySession.get(sessionId);
    },
    hasSession(sessionId) {
      return bySession.has(sessionId);
    },
    clearSession(sessionId) {
      bySession.delete(sessionId);
    },
    sessionIds() {
      return [...bySession.keys()];
    },
    pushPromptStash(snapshot, sessionId = DEFAULT_STASH_SESSION) {
      if (isEmptySnapshot(snapshot)) return undefined;
      const stashedAt = now();
      const copied = cloneSnapshot(snapshot, stashedAt);
      const entry: PromptStashEntry = {
        id: nextStashId++,
        title: promptStashTitle(copied.text),
        snapshot: copied,
        stashedAt,
      };
      const stack = stackFor(sessionId);
      stack.push(entry);
      if (stack.length > maxStash) {
        stack.splice(0, stack.length - maxStash);
      }
      return entry;
    },
    popPromptStash(sessionId = DEFAULT_STASH_SESSION) {
      const stack = stacks.get(sessionId.trim() || DEFAULT_STASH_SESSION);
      if (stack === undefined || stack.length === 0) return undefined;
      return stack.pop();
    },
    peekPromptStash(sessionId = DEFAULT_STASH_SESSION) {
      const stack = stacks.get(sessionId.trim() || DEFAULT_STASH_SESSION);
      return stack?.at(-1);
    },
    listPromptStash(sessionId = DEFAULT_STASH_SESSION) {
      const stack = stacks.get(sessionId.trim() || DEFAULT_STASH_SESSION);
      return stack === undefined ? [] : [...stack].reverse();
    },
    clearPromptStash(sessionId = DEFAULT_STASH_SESSION) {
      stacks.delete(sessionId.trim() || DEFAULT_STASH_SESSION);
    },
  };
}
