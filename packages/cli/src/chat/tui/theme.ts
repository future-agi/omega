import { resolveCustomTheme, resolveDesignerTheme } from "./themes.js";
import { TUI_THEME_NAMES } from "./theme-catalog.js";

export { TUI_THEME_NAMES, TUI_THEME_COUNT } from "./theme-catalog.js";

/**
 * Shared palette for the Ink chat TUI. Color strings are whatever Ink's <Text color=…> accepts
 * (named chalk colors or hex), plus two kinds of value that carry no colour at all:
 *   • {@link TERMINAL_DEFAULT_FOREGROUND} (the empty string): Ink emits no colour code, so the cell
 *     keeps the terminal's own default foreground. Body text, the brand and the user's prefix use it
 *     in every palette, because only the terminal knows a colour that reads on its own background.
 *   • chalk's `dim` and `bold` modifier names, which only the plain palette uses: Ink resolves any
 *     name chalk has, and those two are SGR 2 and SGR 1, never a colour.
 * Keep this the single source of color so every component reads as one designed product.
 *
 * House language — "forge": warm charcoal + copper. Dense, calm, not a toy. Distinct from the
 * default-ANSI cyan most terminal agents use, and from teal/violet "aurora" leftovers.
 * THREE deliberate accents form the hierarchy:
 *   • brand     = copper   — the product mark + the assistant's voice (the name at the start).
 *   • accent    = brass    — interactive / structural (tools, selection, society, headings).
 *   • highlight = ember    — special / signature (the Ω mark, forge, emphasis).
 * Hex degrades to the nearest ANSI on 16-color terminals; truecolor terminals get the exact tone.
 */
export interface TuiTheme {
  /** The name of the product. {@link TERMINAL_DEFAULT_FOREGROUND} in every shipped palette. */
  readonly brand: string;
  readonly accent: string;
  readonly accentBright: string;
  /** The signature third accent (ember copper) — the Ω mark, forge, special emphasis. */
  readonly highlight: string;
  /** Body text. {@link TERMINAL_DEFAULT_FOREGROUND} in every shipped palette. */
  readonly text: string;
  readonly muted: string;
  readonly dim: string;
  readonly success: string;
  readonly warn: string;
  readonly danger: string;
  readonly border: string;
  /** The colored card-edge glow (cards glow in copper instead of dull gray outlines). */
  readonly glow: string;
  /**
   * A subtle raised-surface background for cards/panels (depth). Omitted on monochrome/plain (no fill).
   * {@link resolveTuiTheme} drops it only when the background is KNOWN to be other than the one the
   * palette was drawn for: under the terminal's default foreground, a dark fill on a light terminal (or
   * a light fill on a dark one) would hide the text it holds. An unknown background keeps it.
   */
  readonly panel?: string;
  /** What the person said. {@link TERMINAL_DEFAULT_FOREGROUND} in every shipped palette. */
  readonly userPrefix: string;
  /** Context-bar fill colors by pressure. */
  readonly ctxGood: string;
  readonly ctxWarn: string;
  readonly ctxBad: string;
}

/**
 * The colour value that is no colour: Ink emits no SGR for an empty colour, so a cell painted with it
 * keeps the terminal's own default foreground, which the terminal chose to read on its own background.
 * Every shipped palette uses it for `text`, `brand` and `userPrefix`; a fixed near-white (`#ececec`)
 * there was invisible on a light terminal. Typed as a string so `color={theme.text}` stays as it is.
 */
export const TERMINAL_DEFAULT_FOREGROUND = "";

/**
 * The FORGE palette — copper on warm charcoal. Was the default until the console went neutral; kept
 * selectable as `/theme forge` so nothing that liked it lost it. Its copper lives in the accents, the
 * card glow and the panel; body text, the brand and the user's prefix are the terminal's own
 * foreground, as in every palette.
 */
export const forgeTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND,
  accent: "#e8c9a0",       // pale brass — interactive + structural
  accentBright: "#f3e6d4", // parchment — glow / highlighted rows
  highlight: "#c4844a",    // ember — the Ω mark + society + special emphasis
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: "#b8b3a8",        // readable secondary
  dim: "#7a756c",          // tertiary / hints
  success: "#d4a06a",      // copper — never process-green
  warn: "#e5a24b",         // amber
  danger: "#e5675e",       // rose
  border: "#5c574e",       // warm slate
  glow: "#d4a06a",
  panel: "#1a1612",        // forge canvas
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#d4a06a",
  ctxWarn: "#e5a24b",
  ctxBad: "#e5675e"
};

/**
 * Default dark palette — NEUTRAL, one accent.
 *
 * This used to be the forge palette above, whose own comment claimed it was "aligned with /app +
 * /console". That alignment stopped being true when the console palette was rewritten from a tinted
 * ramp to a neutral greyscale with a single blue accent: the TUI was then the only surface still
 * carrying a hue, and the comment asserting otherwise was the last thing pointing at it.
 *
 * The hexes below are the console's own tokens, so the two surfaces are the same product again:
 * `--bg-base #171717`, `--line #2e2e2e`, `--text-dim #a1a1a1`, `--accent #4d9dff`, `--accent-hi
 * #6fb1ff`. Body text, the brand and the user's prefix are the terminal's own foreground rather than
 * the console's `--text-hi #ececec`: on a light terminal that near-white was invisible.
 *
 * WARN and DANGER stay warm on purpose. Amber and rose are not decoration here — they are the only
 * two colours that mean something, and a neutral surface is exactly what lets them read. "One
 * accent" is about chrome, not about muting the states a user needs to notice.
 *
 * SUCCESS is the accent, not a green. That much of the old palette's reasoning survives intact:
 * process-green is the reflex choice and it is what makes a terminal look generic.
 */
export const defaultTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND, // the assistant voice — the terminal's own text colour
  accent: "#4d9dff",       // the ONE colour: interactive + structural
  accentBright: "#6fb1ff", // glow / highlighted rows
  highlight: "#4d9dff",    // the Ω mark + society + special emphasis
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: "#a1a1a1",        // readable secondary
  dim: "#6e6e6e",          // tertiary / hints
  success: "#4d9dff",      // the accent — never process-green
  warn: "#e5a24b",         // amber — a state, not decoration
  danger: "#e5675e",       // rose — a state, not decoration
  border: "#2e2e2e",       // console --line
  glow: "#4d9dff",
  panel: "#171717",        // console --bg-base
  userPrefix: TERMINAL_DEFAULT_FOREGROUND, // the user's voice, plain
  ctxGood: "#4d9dff",
  ctxWarn: "#e5a24b",
  ctxBad: "#e5675e"
};

/** The forge palette for light terminals — copper/umber. Selectable as `/theme forge` on a light bg. */
export const forgeLightTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND,
  accent: "#6b5344",       // warm umber
  accentBright: "#4a3b32", // deep umber
  highlight: "#9a6b3a",    // copper
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: "#4b5563",
  dim: "#6b7280",
  success: "#8b5e34",
  warn: "#b45309",
  danger: "#be123c",
  border: "#c4b8a8",
  glow: "#8b5e34",
  panel: "#f6f3ee",
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#8b5e34",
  ctxWarn: "#b45309",
  ctxBad: "#be123c"
};

/**
 * Light-terminal palette: NEUTRAL, matching the console's light tokens. Body text is the terminal's
 * own foreground, which a light terminal draws dark. The accent is the console's light-theme blue
 * (`#0b57d0`), which is the WCAG-corrected one, not the dark-theme `#4d9dff` — that fails contrast
 * on white.
 */
export const lightTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND,
  accent: "#0b57d0",       // console light --accent (contrast-corrected)
  accentBright: "#0842a0",
  highlight: "#0b57d0",
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: "#4b5563",
  dim: "#6a6a6a",          // console light --text-faint
  success: "#0b57d0",      // the accent — never process-green
  warn: "#b45309",         // amber — a state
  danger: "#be123c",       // rose — a state
  border: "#d4d4d4",
  glow: "#0b57d0",
  panel: "#f7f7f7",
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#0b57d0",
  ctxWarn: "#b45309",
  ctxBad: "#be123c"
};

/**
 * Monochrome palette for NO_COLOR, accessibility and clean copy-paste: no colour code at all
 * (no-color.org). Every word keeps the terminal's default foreground, secondary text and hints too: they carry
 * information, and faint is half as readable. Only frames are `dim` (SGR 2); accents, warnings and errors are `bold` (SGR 1),
 * next to the glyphs (`✗`, `⚠`, `❯`) the components already draw. No `panel`: no fill either.
 */
export const plainTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND,
  accent: "bold",
  accentBright: "bold",
  highlight: "bold",
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: TERMINAL_DEFAULT_FOREGROUND,
  dim: TERMINAL_DEFAULT_FOREGROUND,
  success: TERMINAL_DEFAULT_FOREGROUND,
  warn: "bold",
  danger: "bold",
  border: "dim",
  glow: "dim",
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: TERMINAL_DEFAULT_FOREGROUND,
  ctxWarn: "bold",
  ctxBad: "bold"
};

/**
 * The palette `auto` uses when the terminal's background is UNKNOWN (no OSC 11 answer, no
 * `COLORFGBG`, no remembered measurement, no `OMEGA_TUI_BACKGROUND`). Body text is the terminal's
 * own foreground; every hex is a mid-tone, which the correction moves into the narrow band that has 4.5:1 on both pure
 * white and pure black, so nothing vanishes on either ground (one grey fits there: hints and secondary text share it); no
 * `panel`, because a fill drawn for one ground is a slab on the other.
 */
export const neutralTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND,
  accent: "#2f7cf6",       // 3.9:1 on white, 5.3:1 on black
  accentBright: "#2f7cf6",
  highlight: "#2f7cf6",
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: "#767676",        // 4.5:1 on white, 4.6:1 on black
  dim: "#808080",          // 3.9:1 on white, 5.3:1 on black
  success: "#2f7cf6",      // the accent — never process-green
  warn: "#c2410c",         // 5.2:1 on white, 4.1:1 on black
  danger: "#dc2626",       // 4.8:1 on white, 4.3:1 on black
  border: "#808080",
  glow: "#2f7cf6",
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#2f7cf6",
  ctxWarn: "#c2410c",
  ctxBad: "#dc2626"
};

/** "Nebula" — dusk ember: dusty rose + copper on warm coal. No violet/fuchsia. */
export const nebulaTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND, accent: "#e8b4a0", accentBright: "#f0d4c4", highlight: "#c4844a",
  text: TERMINAL_DEFAULT_FOREGROUND, muted: "#c4b8a8", dim: "#8a7e70", success: "#d4a06a", warn: "#e5a24b", danger: "#e5675e",
  border: "#6a5a4c", glow: "#d4a06a", panel: "#1c1612", userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#d4a06a", ctxWarn: "#e5a24b", ctxBad: "#e5675e"
};

/** "Matrix" — ember on coal. Named for the slash catalog; the palette is warm, not green. */
export const matrixTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND, accent: "#f0c080", accentBright: "#f6d9a8", highlight: "#d4a06a",
  text: TERMINAL_DEFAULT_FOREGROUND, muted: "#c4a878", dim: "#8a6e48", success: "#e8a45a", warn: "#f0c080", danger: "#e5675e",
  border: "#6b4e2e", glow: "#e8a45a", panel: "#14110c", userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#e8a45a", ctxWarn: "#f0c080", ctxBad: "#e5675e"
};

/** "Ice" — parchment / warm silver. Named for the slash catalog; no cyan/teal. */
export const iceTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND, accent: "#d4c4b0", accentBright: "#ebe3d6", highlight: "#d4a06a",
  text: TERMINAL_DEFAULT_FOREGROUND, muted: "#b8aea0", dim: "#7a7268", success: "#d4a06a", warn: "#e5a24b", danger: "#e5675e",
  border: "#5c564c", glow: "#c9bdb0", panel: "#161412", userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#d4a06a", ctxWarn: "#e5a24b", ctxBad: "#e5675e"
};

export type TuiThemeName =
  | "future-agi"
  | "midnight-obsidian"
  | "tokyo-night"
  | "catppuccin-mocha"
  | "nord-frost"
  | "solarized-light"
  | "paper-light"
  | "color" | "dark" | "auto" | "light" | "plain" | "nebula" | "matrix" | "ice" | "forge";


/**
 * The theme a launch with no saved `theme` opens on (X02): `auto`, which measures the terminal's
 * background (OSC 11) and opens on the light palette, the dark one, or, when the terminal does not
 * say, the neutral one; body text is the terminal's own foreground in all three. It was `color`, the
 * dark palette, whose near-white text was invisible on a light terminal.
 */
export const DEFAULT_TUI_THEME_NAME = "auto";

/**
 * W2-11 — what is known of the terminal the palettes are drawn on, for the `auto` theme and for the correction
 * every palette goes through ({@link readablePalette}). Set once at launch by entry.tsx and fast-boot.tsx from
 * terminal-background.ts detection (env override → OSC-11 answer → COLORFGBG → persisted per-`TERM_PROGRAM`
 * profile); no background = nothing detected: `auto` opens on {@link neutralTuiTheme}; an explicitly chosen theme
 * is drawn for the ground it was made for. Module-level so BOTH resolution sites (preferences mount seeding and
 * the live `/theme` handler) read the same truth without threading a parameter through the shared App seam.
 */
let terminalGround: TerminalGround = {};
/** This terminal said nothing: its background is what an earlier start measured under the same name, and that can have been another window. */
let groundOnlyRemembered = false;
let terminalDepth: ColourDepth = "truecolor";

/**
 * Register the launch-time background detection result (tests reset with undefined), its colour when measured, and
 * whether it is only remembered from an earlier start.
 */
export function setAutoThemeBackground(background: "light" | "dark" | undefined, colour?: string, onlyRemembered = false): void {
  groundOnlyRemembered = background !== undefined && onlyRemembered;
  terminalGround = { background, ...(background !== undefined && colour !== undefined ? { colour } : {}) };
}

/** The terminal's background as it is known now, with its colour when the terminal has said it. */
export function measuredGround(): { readonly background?: "light" | "dark" | undefined; readonly colour?: string | undefined } {
  return terminalGround;
}

/** How this terminal is drawn on, as registered below. */
export function tuiColourDepth(): ColourDepth {
  return terminalDepth;
}

/** Register how this terminal is drawn on: a hex means nothing to one without 24-bit colour. */
export function setTuiColourDepth(depth: ColourDepth): void {
  terminalDepth = depth;
}

/** The currently-registered detected background (receipts + tests). */
export function detectedAutoThemeBackground(): "light" | "dark" | undefined {
  return terminalGround.background;
}

/**
 * The colour of a line that has to be read: the message that was sent, what a command did. Where the background is only
 * remembered it is the terminal's own text colour, because this window can be the other one; `colour` otherwise.
 */
export function readInEveryWindow(colour: string): string {
  return groundOnlyRemembered ? TERMINAL_DEFAULT_FOREGROUND : colour;
}

/**
 * The text colour on a card with a fill. The terminal's own colour reads on its window, but not on the fill of the
 * other half. So as long as the terminal has not said which window this is, the text gets a colour made for the fill.
 */
export function textOnCard(theme: TuiTheme): string {
  const fill = shownHex(theme.panel ?? "");
  if (theme.text !== TERMINAL_DEFAULT_FOREGROUND || fill === undefined) return theme.text;
  if (terminalGround.background !== undefined && !groundOnlyRemembered) return theme.text;
  return relativeLuminance(fill) > 0.18 ? "#171717" : "#e4e4e4";
}

/** One stable corrected copy per palette and terminal, so a re-resolve returns the same object (React state, `toBe`). */
const corrected = new WeakMap<TuiTheme, Map<string, TuiTheme>>();

/**
 * `palette` as this terminal draws it: every word and frame readable on the palette's panel and on the terminal's
 * background, the fills left out on a background KNOWN to be the other half. The same object when the table already
 * reads here. {@link resolveTuiTheme} and `applySkin` pass every palette through it.
 */
export function readableOnThisTerminal(palette: TuiTheme): TuiTheme {
  const terminal = `${terminalDepth} ${terminalGround.background ?? "unknown"} ${terminalGround.colour ?? ""}`;
  const copies = corrected.get(palette) ?? new Map<string, TuiTheme>();
  if (copies.size === 0) corrected.set(palette, copies);
  const drawn = copies.get(terminal) ?? readablePalette(palette, terminalGround, terminalDepth);
  copies.set(terminal, drawn);
  return drawn;
}

/**
 * Resolve a theme by name. `auto` (the default: no palette chosen) follows the detected background:
 * light → the light palette, dark → the default palette, unknown → {@link neutralTuiTheme}. Any other
 * name is an explicit choice and wins whether or not the terminal answers: `color`/`dark` → the default
 * palette, `forge` → forge-light only on a known light ground, then `light`/`plain`/`nebula`/`matrix`/
 * `ice`. Its hues never change; their lightness moves where they would not read ({@link readableOnThisTerminal}).
 */
export function resolveTuiTheme(name: string): TuiTheme {
  return readableOnThisTerminal(paletteTable(name));
}

/** The table behind a name, before any correction for the terminal (`omega theme --json` reports its colours). */
export function paletteTable(name: string): TuiTheme {
  const chosen = resolveCustomTheme(name) ?? resolveDesignerTheme(name);
  if (chosen !== undefined) return chosen;
  switch (name.toLowerCase()) {
    case "auto":
      return terminalGround.background === "light"
        ? lightTuiTheme
        : terminalGround.background === "dark" ? defaultTuiTheme : neutralTuiTheme;
    case "light":
      return lightTuiTheme;
    case "forge": // follows the same light/dark detection `auto` uses
      return terminalGround.background === "light" ? forgeLightTuiTheme : forgeTuiTheme;
    case "plain":
      return plainTuiTheme;
    case "nebula":
      return nebulaTuiTheme;
    case "matrix":
      return matrixTuiTheme;
    case "ice":
      return iceTuiTheme;
    default:
      return defaultTuiTheme;
  }
}

/**
 * The terminal's color depth (T3). Ordered least → most capable. `mono` = no color at all (NO_COLOR / a
 * hueless terminal); the other three describe how many colors the terminal can show. Chalk/Ink already downsample
 * hex → the nearest ANSI for `ansi256`/`ansi16` at render time, so this classification's load-bearing branch is
 * `mono` (→ the `plainTuiTheme`, which carries no colour at all); the rest inform capability reporting.
 */
export type TuiColorCapability = "mono" | "truecolor" | "ansi256" | "ansi16";

/**
 * Detect the terminal's color capability from the environment (pure — the single classifier for T3). Precedence:
 *   • NO_COLOR present + non-empty (no-color.org) → `mono`, overriding everything else.
 *   • COLORTERM = truecolor | 24bit → `truecolor` (24-bit; exact hex).
 *   • TERM contains `256color` → `ansi256`.
 *   • otherwise → `ansi16` (the safe floor).
 */
export function detectColorCapability(env: NodeJS.ProcessEnv): TuiColorCapability {
  if ((env.NO_COLOR ?? "").length > 0) {
    return "mono";
  }
  const colorterm = (env.COLORTERM ?? "").toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") {
    return "truecolor";
  }
  if ((env.TERM ?? "").toLowerCase().includes("256color")) {
    return "ansi256";
  }
  return "ansi16";
}

/** Premium braille spinner frames (shared with the line-based chat). */
export const TUI_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/**
 * Selectable busy-indicator styles (ST7, `/indicator`). All single-width frames so the surrounding
 * layout never shifts as the spinner animates. `braille` is the default.
 */
export const SPINNER_STYLES: Readonly<Record<string, readonly string[]>> = {
  braille: TUI_SPINNER_FRAMES,
  line: ["|", "/", "-", "\\"],
  arc: ["◜", "◠", "◝", "◞", "◡", "◟"],
  circle: ["◴", "◷", "◶", "◵"],
  bounce: ["⠁", "⠂", "⠄", "⠂"],
  dots: ["·", "•", "●", "•"],
  pulse: ["○", "◎", "◉", "●", "◉", "◎"]
};

export const SPINNER_STYLE_NAMES = Object.keys(SPINNER_STYLES);

/** Resolve a spinner style by name; unknown names fall back to the braille default. */
export function resolveSpinnerFrames(name: string): readonly string[] {
  return SPINNER_STYLES[name.toLowerCase()] ?? TUI_SPINNER_FRAMES;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readablePalette, relativeLuminance, shownHex, type ColourDepth, type TerminalGround } from "./readable-palette.js";
