import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { versionIn } from "../../cli-version.js";
import { connectHomeDir } from "../../connect/store.js";
import { ensurePrivateOmegaDir } from "../config.js";
import { LIST_KNOWN_AFTER } from "./bottom-rows.js";
import { isEditorChoice } from "./editor-links.js";
import { DEFAULT_MOTION_LEVEL, MOTION_LEVELS, type MotionLevel, resolveMotionLevel } from "./motion.js";
import { applySkin, DEFAULT_SKIN_NAME, resolveSkin, SKIN_NAMES } from "./skin.js";
import {
  DEFAULT_TUI_THEME_NAME,
  plainTuiTheme,
  resolveSpinnerFrames,
  resolveTuiTheme,
  SPINNER_STYLE_NAMES,
  TUI_SPINNER_FRAMES,
  TUI_THEME_NAMES,
  type TuiTheme,
} from "./theme.js";
import { savePersistedThemeToConfig } from "./theme-config-write.js";
import { loadPersistedThemeFromConfig } from "./themes.js";
import { scrollSpeedIn } from "./wheel-step.js";

/**
 * Canonical customizable status-line items (adopted from Codex `/statusline` picker `#17827`).
 * Order in {@link TuiPreferences.statusLineItems} determines left-to-right rendering order.
 */
export const STATUS_LINE_ITEM_IDS = [
  "model",
  "cwd",
  "git-branch",
  "branch-diff",
  "context-remaining",
  "context-used",
  "session-cost",
  "cache-hit",
  "active-agents",
  "approval-mode",
  "thread-name",
] as const;

export type StatusLineItemId = (typeof STATUS_LINE_ITEM_IDS)[number];

const STATUS_LINE_ITEM_SET: ReadonlySet<string> = new Set(STATUS_LINE_ITEM_IDS);

/** Backwards-compatible default status-line items when the user has not customized `/statusline`. */
export const DEFAULT_STATUS_LINE_ITEMS: readonly StatusLineItemId[] = [
  "approval-mode",
  "model",
  "cwd",
  "git-branch",
  "session-cost",
  "context-remaining",
];

export const DEFAULT_STATUS_LINE_THEME_COLORS = true;
export const DEFAULT_COPY_ON_SELECT = true;
export const DEFAULT_MOUSE_CAPTURE = true;

export function isStatusLineItemId(value: string): value is StatusLineItemId {
  return STATUS_LINE_ITEM_SET.has(value);
}

/**
 * W1-06 — durable terminal preferences. `/theme`, `/skin`, `/indicator`, `/vim`, `/verbose`, and
 * `/statusline` used to live in session `useState` and silently revert every launch. This module is
 * the one store (`~/.omega/tui-preferences.json`, 0600, corrupt file → defaults) plus the pure
 * seeding logic the TUI reads at mount. Persistence is fail-soft: a save that cannot land keeps the
 * live session working and only durability is lost.
 *
 * `save` is a read-MERGE-write, per key: it re-reads the file at write time and only the keys the
 * caller passes (with currently-valid values) overwrite what is on disk. Two concurrent TUIs
 * therefore never revert each other's "(saved)" changes with a stale mount snapshot, and keys a
 * NEWER binary wrote (unknown to this one) round-trip untouched — sanitizing to the known
 * whitelist happens at the READ boundary (`load`), never destructively at the write boundary.
 */

export interface TuiPreferences {
  /** One of {@link TUI_THEME_NAMES} (lowercase). */
  readonly theme?: string;
  /** One of {@link SKIN_NAMES} (lowercase). */
  readonly skin?: string;
  /** One of {@link SPINNER_STYLE_NAMES} (lowercase) — the `/indicator` busy-spinner style. */
  readonly indicator?: string;
  /** `/vim` composer editing mode. */
  readonly vim?: boolean;
  /**
   * Written by 1.12.2 and older, where Ctrl+O saved it in passing. It is kept for them and opens nothing here: `/verbose`
   * is saved as {@link stepsOpen}.
   */
  readonly verbose?: boolean;
  /** `/verbose`: every step stays open in the chat (full tool output + thinking). */
  readonly stepsOpen?: boolean;
  /** The one line about the closed steps was said (run-words.ts, `stepsClosedNotice`). */
  readonly stepsClosedSaid?: boolean;
  /** `/editor`: the editor that a file opens in, one of {@link EDITORS} by its id, or {@link NO_EDITOR}. */
  readonly editor?: string;
  /** Whoever marked with the mouse for the first time was told how the terminal itself marks (run-words.ts, `ownMarkingWord`). */
  readonly ownMarkingSaid?: boolean;
  /** How often the list under the message was opened, up to the number after which nothing explains it any more. */
  readonly listOpened?: number;
  /** `/message-box`: `bottom` keeps it there while the chat scrolls above it (absent: message-box.ts decides). */
  readonly messageBox?: "bottom" | "end";
  /** Rows that the full-screen chat moves for one report of the wheel, 1 to 10 (absent: wheel-step.ts decides). */
  readonly scrollSpeed?: number | null;
  /** The version of the last start, for what is new since then (whats-new.ts). */
  readonly startedVersion?: string;
  /** `/focus` answer-first transcript projection. */
  readonly focus?: boolean;
  /** W2-12 — animation motion level (one of {@link MOTION_LEVELS}). `off` = the `/access` calm surface. */
  readonly motion?: string;
  /** Compact grouped tool progress blocks in the TUI (default true). */
  readonly progressGrouping?: boolean;
  /** Tips in interactive chat: the rotating row under the input and one at the start (default false). */
  readonly tips?: boolean;
  /**
   * Keep the terminal's own (hardware) cursor visible at the composer's insertion point, so IME
   * candidate windows, screen magnifiers and readers that follow the cursor track typing. It is on
   * by default; `/ime off` turns it off and `/access on` still turns it on as part of that profile.
   */
  readonly hardwareCursor?: boolean;
  /**
   * W2-11 — measured terminal background per terminal profile (`TERM_PROGRAM`/`TERM` key): the
   * `auto` theme's persisted OSC-11 detection cache, so later launches seed instantly without a
   * raw-tty round-trip. Written via load-merge-save (terminal-background.ts) — a save replaces the
   * whole map, so callers must merge the current entries first.
   */
  readonly backgrounds?: Readonly<Record<string, "light" | "dark">>;
  /** Ordered list of enabled `/statusline` items (absent → {@link DEFAULT_STATUS_LINE_ITEMS}). */
  readonly statusLineItems?: readonly StatusLineItemId[];
  /** Whether `/statusline` applies colors from the active `/theme` (absent → true). */
  readonly statusLineThemeColors?: boolean;
  /** Whether releasing a mouse selection copies automatically to the clipboard (absent → true). */
  readonly copyOnSelect?: boolean;
  /** Whether fullscreen mode captures mouse scroll/click/selection events (absent → true). */
  readonly mouseCapture?: boolean;
}

export interface TuiPreferencesStore {
  /**
   * True when saves outlive this process (the file store). Receipts append "(saved)" ONLY when
   * this is true — a memory-backed store must never advertise durability it does not have.
   */
  readonly persistent: boolean;
  readonly load: () => TuiPreferences;
  /**
   * Merge the given keys into the stored set (per-key last-writer-wins; see the module doc).
   * Returns whether the save actually LANDED — the file store reports `false` when the write
   * failed (unwritable home, disk full), so receipts key "(saved)" on the real outcome instead
   * of the store type (finding 22: a swallowed write must never print "(saved)").
   */
  readonly save: (prefs: TuiPreferences) => boolean;
}

/** The durable preferences file, honoring `OMEGA_HOME` like the rest of the config system. */
export function tuiPreferencesFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "tui-preferences.json");
}

/**
 * Drop anything that is not a known preference with a currently-valid value (unknown names would
 * otherwise round-trip garbage into the UI). Pure; string values are lowercased before validation.
 */
export function sanitizeTuiPreferences(raw: unknown): TuiPreferences {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const input = raw as Record<string, unknown>;
  const out: {
    theme?: string;
    skin?: string;
    indicator?: string;
    vim?: boolean;
    verbose?: boolean;
    stepsOpen?: boolean;
    stepsClosedSaid?: boolean;
    ownMarkingSaid?: boolean;
    editor?: string;
    listOpened?: number;
    scrollSpeed?: number | null;
    startedVersion?: string;
    focus?: boolean;
    messageBox?: "bottom" | "end";
    motion?: string;
    progressGrouping?: boolean;
    tips?: boolean;
    hardwareCursor?: boolean;
    backgrounds?: Record<string, "light" | "dark">;
    statusLineItems?: StatusLineItemId[];
    statusLineThemeColors?: boolean;
    copyOnSelect?: boolean;
    mouseCapture?: boolean;
  } = {};
  if (typeof input.theme === "string" && TUI_THEME_NAMES.includes(input.theme.toLowerCase())) {
    out.theme = input.theme.toLowerCase();
  }
  if (typeof input.skin === "string" && SKIN_NAMES.includes(input.skin.toLowerCase())) {
    out.skin = input.skin.toLowerCase();
  }
  if (typeof input.indicator === "string" && SPINNER_STYLE_NAMES.includes(input.indicator.toLowerCase())) {
    out.indicator = input.indicator.toLowerCase();
  }
  if (typeof input.vim === "boolean") {
    out.vim = input.vim;
  }
  if (typeof input.verbose === "boolean") {
    out.verbose = input.verbose;
  }
  if (typeof input.stepsOpen === "boolean") {
    out.stepsOpen = input.stepsOpen;
  }
  if (typeof input.stepsClosedSaid === "boolean") {
    out.stepsClosedSaid = input.stepsClosedSaid;
  }
  if (typeof input.editor === "string" && isEditorChoice(input.editor)) {
    out.editor = input.editor;
  }
  if (typeof input.ownMarkingSaid === "boolean") {
    out.ownMarkingSaid = input.ownMarkingSaid;
  }
  if (typeof input.listOpened === "number" && Number.isInteger(input.listOpened) && input.listOpened > 0) {
    out.listOpened = Math.min(input.listOpened, LIST_KNOWN_AFTER);
  }
  if (input.messageBox === "bottom" || input.messageBox === "end") {
    out.messageBox = input.messageBox;
  }
  // A save adds to the file, so what a person takes back is written as nothing.
  const scrollSpeed = input.scrollSpeed === null ? null : scrollSpeedIn(input.scrollSpeed);
  if (scrollSpeed !== undefined) {
    out.scrollSpeed = scrollSpeed;
  }
  const startedVersion = versionIn(input.startedVersion);
  if (startedVersion !== undefined) {
    out.startedVersion = startedVersion;
  }
  if (typeof input.focus === "boolean") {
    out.focus = input.focus;
  }
  if (typeof input.motion === "string" && MOTION_LEVELS.includes(input.motion.toLowerCase() as MotionLevel)) {
    out.motion = input.motion.toLowerCase();
  }
  if (typeof input.progressGrouping === "boolean") {
    out.progressGrouping = input.progressGrouping;
  }
  if (typeof input.tips === "boolean") {
    out.tips = input.tips;
  }
  if (typeof input.hardwareCursor === "boolean") {
    out.hardwareCursor = input.hardwareCursor;
  }
  // W2-11 — per-terminal-profile background cache: keep only "light"/"dark" values under non-empty
  // profile keys; anything else (garbage values, wrong shapes) is dropped, never round-tripped.
  if (input.backgrounds !== null && typeof input.backgrounds === "object" && !Array.isArray(input.backgrounds)) {
    const entries = Object.entries(input.backgrounds as Record<string, unknown>).filter(
      (entry): entry is [string, "light" | "dark"] =>
        entry[0].length > 0 && (entry[1] === "light" || entry[1] === "dark"),
    );
    if (entries.length > 0) {
      out.backgrounds = Object.fromEntries(entries);
    }
  }
  if (Array.isArray(input.statusLineItems)) {
    const seen = new Set<StatusLineItemId>();
    const valid: StatusLineItemId[] = [];
    for (const item of input.statusLineItems) {
      if (typeof item !== "string") continue;
      const lowered = item.trim().toLowerCase();
      if (isStatusLineItemId(lowered) && !seen.has(lowered)) {
        seen.add(lowered);
        valid.push(lowered);
      }
    }
    // Preserve an explicit empty list `[]` (user unchecked every item), but drop an array of pure garbage.
    if (input.statusLineItems.length === 0 || valid.length > 0) {
      out.statusLineItems = valid;
    }
  }
  if (typeof input.statusLineThemeColors === "boolean") {
    out.statusLineThemeColors = input.statusLineThemeColors;
  }
  if (typeof input.copyOnSelect === "boolean") {
    out.copyOnSelect = input.copyOnSelect;
  }
  if (typeof input.mouseCapture === "boolean") {
    out.mouseCapture = input.mouseCapture;
  }
  return out;
}

/** Resolve ordered status-line items from saved preferences, falling back to backwards-compatible defaults. */
export function resolveStatusLineItems(prefs: TuiPreferences): readonly StatusLineItemId[] {
  const sane = sanitizeTuiPreferences(prefs);
  return sane.statusLineItems ?? DEFAULT_STATUS_LINE_ITEMS;
}

/** Resolve whether the status line uses active theme colors (default true). */
export function resolveStatusLineThemeColors(prefs: TuiPreferences): boolean {
  const sane = sanitizeTuiPreferences(prefs);
  return sane.statusLineThemeColors ?? DEFAULT_STATUS_LINE_THEME_COLORS;
}

/** Resolve whether mouse selection automatically copies on release (default true). */
export function resolveCopyOnSelect(prefs: TuiPreferences): boolean {
  const sane = sanitizeTuiPreferences(prefs);
  return sane.copyOnSelect ?? DEFAULT_COPY_ON_SELECT;
}

/** Resolve whether fullscreen mouse capture is enabled (default true). */
export function resolveMouseCapture(prefs: TuiPreferences): boolean {
  const sane = sanitizeTuiPreferences(prefs);
  return sane.mouseCapture ?? DEFAULT_MOUSE_CAPTURE;
}

/** The real store: a small owner-only JSON file. Missing/corrupt file → defaults, never an error. */
export function fileTuiPreferencesStore(
  filePath = tuiPreferencesFilePath(),
  env: NodeJS.ProcessEnv = process.env,
): TuiPreferencesStore {
  // OMEGA_THEME is a launch-only override. Keep the rest of env for config resolution, but anchor
  // the persisted config beside the preferences file when callers provide an explicit path.
  const omegaDirEnv: NodeJS.ProcessEnv = { ...env, OMEGA_HOME: path.dirname(filePath) };
  const launchTheme = env["OMEGA_THEME"]?.trim().toLowerCase();
  const launchThemeOverride =
    launchTheme !== undefined && TUI_THEME_NAMES.includes(launchTheme) ? launchTheme : undefined;
  // The raw on-disk object (not sanitized): unknown keys a newer binary wrote must survive a save.
  const readRaw = (): Record<string, unknown> => {
    try {
      if (!existsSync(filePath)) return {};
      const parsed = readJsonFileSync(filePath);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };
  return {
    persistent: true,
    load: () => {
      const sanitized = sanitizeTuiPreferences(readRaw());
      // An environment override must win over a saved TUI choice, otherwise separate sessions
      // cannot be visually distinguished. It is intentionally not written back by save below.
      if (launchThemeOverride !== undefined) {
        return { ...sanitized, theme: launchThemeOverride };
      }
      if (sanitized.theme === undefined) {
        const configTheme = loadPersistedThemeFromConfig(omegaDirEnv);
        if (configTheme !== undefined && TUI_THEME_NAMES.includes(configTheme)) {
          return { ...sanitized, theme: configTheme };
        }
      }
      return sanitized;
    },
    save: (prefs) => {
      try {
        // Read-merge-write: re-read the CURRENT file so another session's save between this
        // session's mount and now is kept — only the keys being saved are overwritten.
        const sanitized = sanitizeTuiPreferences(prefs);
        // App persistence passes the complete in-memory preference set. Do not turn a launch-only
        // OMEGA_THEME value into a durable choice when another preference is saved.
        const persisted =
          launchThemeOverride !== undefined && sanitized.theme === launchThemeOverride
            ? (Object.fromEntries(
                Object.entries(sanitized).filter(([key]) => key !== "theme"),
              ) as TuiPreferences)
            : sanitized;
        const next = { ...readRaw(), ...persisted };
        ensurePrivateOmegaDir(path.dirname(filePath));
        writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        // Every preference is saved with the theme. The settings are written, which waits for the disk, only for another one.
        if (persisted.theme !== undefined && persisted.theme !== loadPersistedThemeFromConfig(omegaDirEnv)) {
          savePersistedThemeToConfig(persisted.theme, omegaDirEnv);
        }
        return true;
      } catch {
        // Fail-soft: the session keeps its live look; only persistence is lost — and the
        // `false` return lets the receipt say so instead of printing a false "(saved)".
        return false;
      }
    },
  };
}

/** Session-only store (bare mounts / tests). `persistent: false` keeps receipts honest — no "(saved)". */
export function memoryTuiPreferencesStore(initial: TuiPreferences = {}): TuiPreferencesStore {
  let prefs = sanitizeTuiPreferences(initial);
  return {
    persistent: false,
    load: () => prefs,
    save: (next) => {
      // Same merge contract as the file store, so tests exercise the real semantics.
      prefs = { ...prefs, ...sanitizeTuiPreferences(next) };
      return true;
    },
  };
}

export interface SeededTuiAppearance {
  readonly theme: TuiTheme;
  readonly themeName: string;
  readonly skinName: string;
  readonly spinnerFrames: readonly string[];
  readonly vimEnabled: boolean;
  readonly verbose: boolean;
  /** Whether `/focus` keeps the answer-first projection across launches (absent means off). */
  readonly focus?: boolean;
  /** What was chosen with `/message-box`; absent when nobody has chosen. */
  readonly messageBox?: "bottom" | "end";
  /** W2-12 — the saved animation motion level (default full). */
  readonly motionLevel: MotionLevel;
  readonly progressGrouping: boolean;
  readonly tips: boolean;
  /** Whether the hardware cursor is kept visible at the composer's insertion point (default on for IME support). */
  readonly hardwareCursor: boolean;
  /** Customized `/statusline` item order (absent when using {@link DEFAULT_STATUS_LINE_ITEMS}). */
  readonly statusLineItems?: readonly StatusLineItemId[];
  /** Customized `/statusline` theme-color flag (absent when using {@link DEFAULT_STATUS_LINE_THEME_COLORS}). */
  readonly statusLineThemeColors?: boolean;
  /** Customized `copyOnSelect` preference (absent when using {@link DEFAULT_COPY_ON_SELECT}). */
  readonly copyOnSelect?: boolean;
  /** Customized `mouseCapture` preference (absent when using {@link DEFAULT_MOUSE_CAPTURE}). */
  readonly mouseCapture?: boolean;
}

/**
 * Resolve the mount-time appearance from saved preferences (pure). Mirrors the live `/theme` +
 * `/skin` handlers: a mono terminal (NO_COLOR) always opens plain — the saved theme is kept on
 * disk but never re-introduces color — and a skin under mono keeps its mark/wordmark rebrand
 * (via `skinName`) without its hex accents. With no saved theme the name is
 * {@link DEFAULT_TUI_THEME_NAME} and the palette is `fallbackTheme`: a real launch passes the `auto`
 * resolution for the background it measured (entry.tsx); a bare mount passes its `theme` prop, the
 * default palette when it is given none.
 */
export function seedTuiAppearance(
  prefs: TuiPreferences,
  options: {
    readonly noColor: boolean;
    readonly fallbackTheme: TuiTheme;
    /**
     * OT-FIX-TUI-2 — reads the chat config's vim preference (`terminalPreferences.vimMode` / `.keymap`,
     * see {@link readChatConfigVimPreference}). Called only when `prefs` holds no saved `/vim` choice:
     * a choice made with `/vim` wins over the config.
     */
    readonly configVim?: () => boolean | undefined;
  },
): SeededTuiAppearance {
  const sane = sanitizeTuiPreferences(prefs);
  const skin = sane.skin !== undefined ? resolveSkin(sane.skin) : undefined;
  const base = options.noColor
    ? plainTuiTheme
    : sane.theme !== undefined
      ? resolveTuiTheme(sane.theme)
      : options.fallbackTheme;
  return {
    theme: skin !== undefined && !options.noColor ? applySkin(base, skin) : base,
    themeName: options.noColor ? "plain" : (sane.theme ?? DEFAULT_TUI_THEME_NAME),
    skinName: skin?.name ?? DEFAULT_SKIN_NAME,
    spinnerFrames: sane.indicator !== undefined ? resolveSpinnerFrames(sane.indicator) : TUI_SPINNER_FRAMES,
    vimEnabled: (sane.vim ?? options.configVim?.()) === true,
    verbose: sane.stepsOpen === true,
    ...(sane.focus === true ? { focus: true } : {}),
    ...(sane.messageBox !== undefined ? { messageBox: sane.messageBox } : {}),
    motionLevel: sane.motion !== undefined ? resolveMotionLevel(sane.motion) : DEFAULT_MOTION_LEVEL,
    progressGrouping: sane.progressGrouping !== false,
    tips: sane.tips === true,
    hardwareCursor: sane.hardwareCursor !== false,
    ...(sane.statusLineItems !== undefined ? { statusLineItems: sane.statusLineItems } : {}),
    ...(sane.statusLineThemeColors !== undefined
      ? { statusLineThemeColors: sane.statusLineThemeColors }
      : {}),
    ...(sane.copyOnSelect !== undefined ? { copyOnSelect: sane.copyOnSelect } : {}),
    ...(sane.mouseCapture !== undefined ? { mouseCapture: sane.mouseCapture } : {}),
  };
}

/** NO_COLOR guard copy for `/theme <color-theme>` (broken-window 4): honest, names the mechanism. */
export function noColorThemeNotice(name: string): string {
  return `theme "${name}" needs a color terminal — NO_COLOR is set, staying plain.`;
}

/** The chat config's vim preference, for {@link seedTuiAppearance}'s `configVim` (OT-FIX-TUI-2). */
export { readChatConfigVimPreference } from "./display-preferences.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonFileSync } from "../../json-file.js";
