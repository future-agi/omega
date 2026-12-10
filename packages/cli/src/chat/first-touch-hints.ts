import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { CHAT_COMMAND_PALETTE } from "./command-palette.js";

/**
 * W3-11 — first-touch hints. A hint fires ONCE, at the exact behavior fork, and only when it points at a
 * capability THIS user has never exercised — e.g. the first turn that edits files surfaces `/undo`, since
 * the durable input history proves the user has never run it. The command word and its description come
 * from the palette registry (so the hint can't rot: a renamed command drops its own hint), and every fired
 * hint is persisted so it never repeats.
 *
 * Selection is pure (unit-verifiable in isolation); the durable "already fired" set lives in a small
 * owner-only JSON file with the same fail-soft discipline as the other chat stores.
 */

/** The behavior forks a hint can attach to. One entry per truly-detectable moment (kept honest, no guessing). */
export type FirstTouchFork = "file-edited";

/** A hint definition: which fork, which never-used capability, and the ONE fork-specific lead-in clause. */
export interface FirstTouchHintDef {
  /** Stable persistence key — never reused, so a shipped hint fires at most once per user. */
  readonly id: string;
  /** The fork this hint attaches to. */
  readonly fork: FirstTouchFork;
  /** The slash command this hint surfaces (must still exist in the registry, or the hint is skipped). */
  readonly command: string;
  /** The fork-specific context clause — the only hand-written words; the rest is the registry summary. */
  readonly lead: string;
}

/**
 * The shipped hints. Deliberately small and honest: each attaches to a fork the TUI can actually detect at
 * settle. The lead-in describes the FORK (stable), never re-describes the command (that's the registry's job).
 */
export const FIRST_TOUCH_HINTS: readonly FirstTouchHintDef[] = [
  {
    id: "file-edited-undo",
    fork: "file-edited",
    command: "/undo",
    lead: "this reply changed files",
  },
];

/**
 * The tools whose diff output MEANS a file was written (GATE-CT-013).
 *
 * The `file-edited` fork used to fire on any tool output that PARSED as a unified diff. A diff in a
 * tool card is not evidence of a write: `shell` running `git diff`, or a review that prints the diff
 * it is reviewing, both produce one having changed nothing. That is how `/review` ended a read-only
 * run with "this reply changed files — try /undo", offering to revert an edit that did not exist.
 *
 * Keyed on the tool that produced the diff instead. A new writing tool that is not listed here makes
 * the hint stay SILENT rather than fire wrongly — the failure this list can have is the harmless one.
 *
 * GATE-CT-017 — but a harmless failure is still a failure, and this list had one. `edit_file` is the
 * build's SURGICAL writer; `file_write` is its NEW-FILE writer, and it emits the same real
 * `evidence.diff` (`unifiedDiff` over the previous content, "new file mode" when there was none)
 * that the card renders and `filesTouchedInDiffs` reads. Listing only `edit_file` meant creating a
 * file — the most common first write anyone makes — changed files while the hint stayed silent.
 * Both writers are listed now.
 *
 * This does not re-open the false positive: a `file_write` that is DECLINED, that fails, or that
 * writes content identical to what was already there carries no diff, so the trigger still counts
 * nothing. The name gates WHICH cards may be read as evidence; the diff is still what proves a write.
 */
export const FILE_WRITING_TOOL_NAMES: readonly string[] = ["edit_file", "file_write"];

/** True when this tool card is one whose diff output means the file system actually changed. */
export function isFileWritingToolCard(card: { readonly name?: string } | undefined): boolean {
  return card?.name !== undefined && FILE_WRITING_TOOL_NAMES.includes(card.name);
}

/** A resolved hint ready to print. */
export interface FirstTouchHint {
  readonly id: string;
  readonly command: string;
  readonly text: string;
}

interface SelectFirstTouchHintInput {
  readonly fork: FirstTouchFork;
  /** Slash tokens the user has already exercised (from the durable input history). */
  readonly used: ReadonlySet<string>;
  /** Hint ids that have already fired (from the durable store). */
  readonly fired: ReadonlySet<string>;
  /** The palette registry. Defaults to the live {@link CHAT_COMMAND_PALETTE}. */
  readonly registry?: ReadonlyArray<readonly [name: string, summary: string]>;
  /** The hint set. Defaults to {@link FIRST_TOUCH_HINTS}. */
  readonly hints?: readonly FirstTouchHintDef[];
}

/**
 * The hint to fire at this fork, or `undefined`. Skips a hint whose command the user already uses (they
 * know it), whose id already fired (never repeat), or whose command no longer exists in the registry
 * (rot guard — a hint never renders a dangling command). The command's live registry summary is spliced
 * in, so the description can't drift from the command.
 */
export function selectFirstTouchHint(input: SelectFirstTouchHintInput): FirstTouchHint | undefined {
  const registry = input.registry ?? CHAT_COMMAND_PALETTE;
  const hints = input.hints ?? FIRST_TOUCH_HINTS;
  const summaries = registrySummaries(registry);
  for (const def of hints) {
    if (def.fork !== input.fork) {
      continue;
    }
    const command = def.command.toLowerCase();
    if (input.used.has(command) || input.fired.has(def.id)) {
      continue;
    }
    const summary = summaries.get(command);
    if (summary === undefined || summary.length === 0) {
      // Rot guard: the command was removed/renamed — never surface a dangling hint.
      continue;
    }
    return { id: def.id, command: def.command, text: renderHintLine(def.lead, def.command, summary) };
  }
  return undefined;
}

/** The one-line hint form — fork context, then the command + its registry summary. */
export function renderHintLine(lead: string, command: string, summary: string): string {
  return `tip: ${lead} — try ${command}: ${summary}`;
}

function registrySummaries(
  registry: ReadonlyArray<readonly [name: string, summary: string]>,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const [name, summary] of registry) {
    const token = name.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (token.length > 0 && typeof summary === "string" && !map.has(token)) {
      map.set(token, summary.trim());
    }
  }
  return map;
}

// ── durable fired-hint store ─────────────────────────────────────────────────────────────────────

/** The set of hint ids that have already fired, plus a fail-soft way to record a new one. */
export interface FirstTouchHintStore {
  /** True when marks outlive this process (the file store). */
  readonly persistent: boolean;
  /** The ids that have already fired. */
  readonly load: () => ReadonlySet<string>;
  /** Record a hint as fired; returns whether the write actually LANDED (a mark that didn't persist may re-fire). */
  readonly markFired: (id: string) => boolean;
}

/** The durable fired-hints file, honoring `OMEGA_HOME` like the rest of the config system. */
export function firstTouchHintsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "chat-first-touch-hints.json");
}

/** Parse a fired-hints file body into an id set (pure). A corrupt/wrong-shape body yields an empty set. */
export function parseFiredHints(raw: string): ReadonlySet<string> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const fired = (parsed as { fired?: unknown } | null)?.fired;
    if (!Array.isArray(fired)) {
      return new Set();
    }
    return new Set(fired.filter((id): id is string => typeof id === "string" && id.length > 0));
  } catch {
    return new Set();
  }
}

/** The real store: a small owner-only JSON file. Missing/corrupt file → empty set, never an error. */
export function fileFirstTouchHintStore(filePath = firstTouchHintsFilePath()): FirstTouchHintStore {
  const read = (): Set<string> => {
    try {
      if (!existsSync(filePath)) {
        return new Set();
      }
      return new Set(parseFiredHints(readFileSync(filePath, "utf8")));
    } catch {
      return new Set();
    }
  };
  return {
    persistent: true,
    load: () => read(),
    markFired: (id) => {
      if (id.length === 0) {
        return false;
      }
      try {
        const fired = read();
        if (fired.has(id)) {
          return true; // already durably recorded
        }
        fired.add(id);
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, `${JSON.stringify({ fired: [...fired] }, null, 2)}\n`, { mode: 0o600 });
        return true;
      } catch {
        // Fail-soft: the live session still shows the hint this once; only the "never again" durability is
        // lost. The false return keeps callers honest about whether the mark actually persisted.
        return false;
      }
    },
  };
}

/** Session-only store (bare mounts / tests) — same contract, nothing touches the disk. */
export function memoryFirstTouchHintStore(initial: readonly string[] = []): FirstTouchHintStore {
  const fired = new Set(initial.filter((id) => id.length > 0));
  return {
    persistent: false,
    load: () => new Set(fired),
    markFired: (id) => {
      if (id.length === 0) {
        return false;
      }
      fired.add(id);
      return true;
    },
  };
}
