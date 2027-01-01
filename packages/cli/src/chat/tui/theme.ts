import { resolveCustomTheme, resolveDesignerTheme } from "./themes.js";
import { TUI_THEME_NAMES } from "./theme-catalog.js";
import { TOKENS, USUAL_PAGE, type Half } from "./theme-tokens.js";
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
 * House language: "Ink", quiet greys on a ground of its own. White, grey and bold carry the order; every colour has one meaning:
 *   • accent    = a pale blue: what can be chosen or opened, such as a file.
 *   • signature = periwinkle, out of the star: Omega itself and the one place where the keys are.
 *   • success   = green, warn = amber, danger = red: how something went. Never decoration.
 * Hex degrades to the nearest ANSI on 16-color terminals; truecolor terminals get the exact tone.
 */
export interface TuiTheme {
  /** The name of the product. {@link TERMINAL_DEFAULT_FOREGROUND} in every shipped palette. */
  readonly brand: string;
  readonly accent: string;
  readonly accentBright: string;
  /** The signature second accent — the Ω mark, special emphasis. */
  readonly highlight: string;
  /** Body text. {@link TERMINAL_DEFAULT_FOREGROUND} in every shipped palette. */
  readonly text: string;
  readonly muted: string;
  readonly dim: string;
  readonly success: string;
  readonly warn: string;
  readonly danger: string;
  readonly border: string;
  /** The colored card-edge glow, for the one card that waits for an answer. */
  readonly glow: string;
  /**
   * The surface that cards, lists, code and the message box stand on (depth). Omitted on monochrome/plain (no fill).
   * {@link resolveTuiTheme} drops it only when the background is KNOWN to be other than the one the
   * palette was drawn for: under the terminal's default foreground, a dark fill on a light terminal (or
   * a light fill on a dark one) would hide the text it holds. An unknown background keeps it.
   */
  readonly panel?: string;
  /** The head of a card or of a table on {@link panel}. Left out: {@link rolesOf} makes one that fits. */
  readonly raised?: string;
  /**
   * The band behind a marked row, and behind the added and removed lines of a diff. Optional like
   * {@link panel}, and stricter: they are left out unless the background is KNOWN to be the palette's own half. Words on
   * them take {@link textOnCard}; `muted` and `accent` read on the band, `success` and `danger` on their own lines.
   */
  readonly messageBand?: string;
  readonly diffAdded?: string;
  readonly diffRemoved?: string;
  /** The background that the window must have for it: the ground of the default look (own-ground.ts). Left out: the terminal's own. */
  readonly ground?: string;
  /** Code inside a sentence. */
  readonly code: string;
  /** Omega's name and star, the sign of the marked row, the cursor. Left out: {@link accent}. */
  readonly signature?: string;
  /** Code in a block of its own. Left out: {@link highlight}, {@link accent}, {@link success} and {@link warn}. */
  readonly codeKeyword?: string;
  readonly codeCall?: string;
  readonly codeString?: string;
  readonly codeNumber?: string;
  readonly codeType?: string;
  readonly codePunctuation?: string;
  /** Subtle muted code token for code inside reasoning/thinking blocks. */
  readonly thinkingCode?: string;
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
  success: "#d4a06a",      // copper: this palette is warm throughout
  warn: "#e5a24b",         // amber
  danger: "#e5675e",       // rose
  border: "#5c574e",       // warm slate
  glow: "#d4a06a",
  panel: "#1a1612", code: "#f3e6d4",        // forge canvas
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#d4a06a",
  ctxWarn: "#e5a24b",
  ctxBad: "#e5675e"
};

/**
 * The default dark palette, "Ink": the colours of theme-tokens.ts under the names that every component knows.
 *
 * Body text, the brand and the user's prefix are the terminal's own foreground: only the terminal knows a colour that
 * reads on its background, and on the look's own ground {@link readablePalette} gives them its words. Green is what went well,
 * amber what waits for the person, red what failed. A new part takes {@link rolesOf} instead of these names.
 */
const ink = (half: Half): TuiTheme => ({
  brand: TERMINAL_DEFAULT_FOREGROUND,
  accent: TOKENS.blue[half],
  accentBright: TOKENS.ice[half],
  highlight: TOKENS.violet[half],
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: TOKENS.soft[half],
  dim: TOKENS.dim[half],
  success: TOKENS.green[half],
  warn: TOKENS.amber[half],
  danger: TOKENS.red[half],
  border: half === "dark" ? "#6d7384" : "#94928b",
  glow: TOKENS.blue[half],
  panel: TOKENS.surface[half],
  raised: TOKENS.raised[half],
  messageBand: TOKENS.mark[half],
  diffAdded: TOKENS.added[half],
  diffRemoved: TOKENS.removed[half],
  code: TOKENS.ice[half],
  signature: TOKENS.accent[half],
  codeKeyword: TOKENS.keyword[half],
  codeCall: TOKENS.call[half],
  codeString: TOKENS.quoted[half],
  codeNumber: TOKENS.number[half],
  codeType: TOKENS.type[half],
  codePunctuation: TOKENS.punctuation[half],
  thinkingCode: TOKENS.thinkingCode[half],
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: TOKENS.green[half],
  ctxWarn: TOKENS.amber[half],
  ctxBad: TOKENS.red[half]
});
export const defaultTuiTheme: TuiTheme = ink("dark");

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
  panel: "#f6f3ee", code: "#4a3b32",
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#8b5e34",
  ctxWarn: "#b45309",
  ctxBad: "#be123c"
};

/** "Ink" for a light terminal: the same steps on paper. */
export const lightTuiTheme: TuiTheme = ink("light");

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
  code: "bold",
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
  accent: "#5f73f0",
  accentBright: "#5f73f0",
  highlight: "#9a5cf0",
  text: TERMINAL_DEFAULT_FOREGROUND,
  muted: "#767676",        // 4.5:1 on white, 4.6:1 on black
  dim: "#808080",          // 3.9:1 on white, 5.3:1 on black
  success: "#1f8a4c",
  warn: "#b8620a",
  danger: "#dc2626",       // 4.8:1 on white, 4.3:1 on black
  border: "#808080",
  glow: "#5f73f0",
  code: "#9a5cf0",
  userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#1f8a4c",
  ctxWarn: "#b8620a",
  ctxBad: "#dc2626"
};

/** "Nebula" — dusk ember: dusty rose + copper on warm coal. No violet/fuchsia. */
export const nebulaTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND, accent: "#e8b4a0", accentBright: "#f0d4c4", highlight: "#c4844a",
  text: TERMINAL_DEFAULT_FOREGROUND, muted: "#c4b8a8", dim: "#8a7e70", success: "#d4a06a", warn: "#e5a24b", danger: "#e5675e",
  border: "#6a5a4c", glow: "#d4a06a", panel: "#1c1612", code: "#f0d4c4", userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#d4a06a", ctxWarn: "#e5a24b", ctxBad: "#e5675e"
};

/** "Matrix" — ember on coal. Named for the slash catalog; the palette is warm, not green. */
export const matrixTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND, accent: "#f0c080", accentBright: "#f6d9a8", highlight: "#d4a06a",
  text: TERMINAL_DEFAULT_FOREGROUND, muted: "#c4a878", dim: "#8a6e48", success: "#e8a45a", warn: "#f0c080", danger: "#e5675e",
  border: "#6b4e2e", glow: "#e8a45a", panel: "#14110c", code: "#f6d9a8", userPrefix: TERMINAL_DEFAULT_FOREGROUND,
  ctxGood: "#e8a45a", ctxWarn: "#f0c080", ctxBad: "#e5675e"
};

/** "Ice" — parchment / warm silver. Named for the slash catalog; no cyan/teal. */
export const iceTuiTheme: TuiTheme = {
  brand: TERMINAL_DEFAULT_FOREGROUND, accent: "#d4c4b0", accentBright: "#ebe3d6", highlight: "#d4a06a",
  text: TERMINAL_DEFAULT_FOREGROUND, muted: "#b8aea0", dim: "#7a7268", success: "#d4a06a", warn: "#e5a24b", danger: "#e5675e",
  border: "#5c564c", glow: "#c9bdb0", panel: "#161412", code: "#ebe3d6", userPrefix: TERMINAL_DEFAULT_FOREGROUND,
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
  | "dracula"
  | "gruvbox"
  | "rose-pine"
  | "kanagawa"
  | "one-dark"
  | "everforest"
  | "github-dark"
  | "vesper"
  | "color" | "dark" | "auto" | "terminal" | "light" | "plain" | "nebula" | "matrix" | "ice" | "forge";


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
interface KnownGround {
  readonly ground: TerminalGround;
  readonly onlyRemembered: boolean;
}
/** What is known without the terminal's own word: an override, COLORFGBG, an earlier start. */
let unasked: KnownGround = { ground: {}, onlyRemembered: false };
/** What the terminal has said at this start, and whether it has shown that it takes a colour from us (own-ground.ts). */
let said: { readonly ground: TerminalGround; readonly isProven: boolean } | undefined;

/**
 * Whether a look goes by the colour that the terminal says. The usual look does so only in a window that has shown that it takes one from us:
 * another one may say a colour that nobody sees, such as the terminal inside an editor, which says white or black by the editor's own
 * setting, whatever window the editor stands in. A terminal with sixteen colours mixes their shades itself, and some do not read on its
 * own window; there the usual look keeps the terminal's own text colour, which reads in every one. A look that somebody chose goes by it.
 */
export function goesByWhatItSays(name: string, isProven: boolean, depth: ColourDepth): boolean {
  const look = name.toLowerCase();
  if (look !== DEFAULT_TUI_THEME_NAME && look !== TERMINALS_OWN) return true;
  return isProven && (look === TERMINALS_OWN || depth !== "ansi16");
}

/** The terminal has said its colour. It counts for each look by {@link goesByWhatItSays}. */
export function terminalHasSaid(answer: { readonly background: Half; readonly colour: string }, isProven: boolean): void {
  said = { ground: { background: answer.background, colour: answer.colour }, isProven };
}

const groundFor = (name: string): KnownGround =>
  said !== undefined && goesByWhatItSays(name, said.isProven, terminalDepth) ? { ground: said.ground, onlyRemembered: false } : unasked;

/** This look is on the screen from now on. */
export function goByGroundOf(name: string): void {
  ({ ground: terminalGround, onlyRemembered: groundOnlyRemembered } = groundFor(name));
}

/**
 * Register the launch-time background detection result (tests reset with undefined), its colour when measured, and
 * whether it is only remembered from an earlier start.
 */
export function setAutoThemeBackground(background: "light" | "dark" | undefined, colour?: string, onlyRemembered = false): void {
  unasked = {
    ground: { background, ...(background !== undefined && colour !== undefined ? { colour } : {}) },
    onlyRemembered: background !== undefined && onlyRemembered,
  };
  said = undefined;
  ({ ground: terminalGround, onlyRemembered: groundOnlyRemembered } = unasked);
}

/** The background of the window as it is now, with its colour when it is known: the look's own or what the terminal has said. */
export function measuredGround(): { readonly background?: "light" | "dark" | undefined; readonly colour?: string | undefined } {
  const worn = groundWorn();
  return worn === undefined ? terminalGround : { ...terminalGround, colour: worn };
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
  return drawnOn(palette, terminalGround);
}

/** From what the chat draws to the table it was made of. */
const tables = new WeakMap<TuiTheme, TuiTheme>();
/** The table behind a palette that was corrected for this terminal; whoever changes some of its colours begins there. */
export const tableOf = (theme: TuiTheme): TuiTheme => tables.get(theme) ?? theme;

/**
 * The same theme as it is drawn where the whole window has the ground of the default look. Another theme, one of the other half and one in
 * sixteen colours stay as they are, on the terminal's own background.
 */
export function onOwnGround(theme: TuiTheme): TuiTheme {
  const [table, half] = [tableOf(theme), terminalGround.background];
  if (half === undefined || terminalDepth === "ansi16" || table.panel !== TOKENS.surface[half] || Object.hasOwn(table, "id")) return theme;
  return drawnOn(table, { background: half, isLooks: true });
}

/** What the chat draws with: on the ground of the look in the full-screen chat of a terminal that takes it, else as it was resolved. */
export const withGround = (theme: TuiTheme, name: string, isFullscreen: boolean): TuiTheme =>
  isFullscreen && canHaveGround() && name.toLowerCase() !== TERMINALS_OWN ? onOwnGround(theme) : theme;

function drawnOn(palette: TuiTheme, ground: TerminalGround): TuiTheme {
  const terminal = `${terminalDepth} ${ground.background ?? "unknown"} ${ground.isLooks === true ? "its own" : (ground.colour ?? "")}`;
  const copies = corrected.get(palette) ?? new Map<string, TuiTheme>();
  if (copies.size === 0) corrected.set(palette, copies);
  const drawn = copies.get(terminal) ?? readablePalette(palette, ground, terminalDepth);
  copies.set(terminal, drawn);
  if (drawn !== palette) tables.set(drawn, palette);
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
  const { ground } = groundFor(name);
  return drawnOn(paletteTable(name, ground), ground);
}

/**
 * What a component asks for: a surface to stand on, or the job of a word. One set for each theme and terminal, so that a part never
 * holds a value and never asks which terminal this is.
 *
 * A surface is `undefined` where none can be drawn (the background is not known, sixteen colours, no colour): then a card or a
 * question that has the keys gets a thin frame, the marked row is reversed, and everything else is held apart by an empty row and bold.
 */
export interface Roles {
  /** False: no fills here, frames instead. */
  readonly hasSurfaces: boolean;
  /** False: not even words have a colour (`plain`, `NO_COLOR`). */
  readonly hasColour: boolean;

  // Surfaces.
  /** The message box, code, output, cards, lists, tables. */
  readonly surface: string | undefined;
  /** The head of a card or a table, the open tab, the title of a question. */
  readonly raised: string | undefined;
  /** What the person said. Nothing that Omega writes stands on it. */
  readonly youBand: string | undefined;
  /** The same in its first moment, and the row of it that stays at the top while one scrolls. */
  readonly youLanding: string | undefined;
  /** The message box: what is not said yet. */
  readonly box: string | undefined;
  /** The marked row: the one place where the keys go. */
  readonly plate: string | undefined;
  /** The same as `surface`: what failed is said by its red title. */
  readonly failed: string | undefined;
  readonly added: string | undefined;
  /** The words that are new inside an added line. */
  readonly addedWords: string | undefined;
  readonly removed: string | undefined;
  readonly removedWords: string | undefined;

  // Words. `text` and `bright` are for words on a surface; on the page itself `theme.text` is the terminal's own colour.
  readonly text: string;
  readonly bright: string;
  /** `bright` on the page itself: the look's own on its ground, else the terminal's. */
  readonly brightOnPage: string;
  /** The second thing: times, tokens, the row that ends a job. */
  readonly muted: string;
  /** Hints: the parts make the names of keys in them one step brighter by themselves. On `plate` and changed lines they take `muted`. */
  readonly dim: string;
  /** Headings of an answer. */
  readonly ice: string;
  /** The one accent: Omega's name and star, the sign of the marked row, the cursor. */
  readonly accent: string;
  /** What a click opens: a file, a folder, an address. */
  readonly omega: string;
  /** A command that runs. */
  readonly violet: string;
  /** Changed, added, passed, done. */
  readonly good: string;
  /** Failed, removed. */
  readonly bad: string;
  /** What waits for the person: a question, the star at their turn. */
  readonly waits: string;
  /** The person's name, on `youBand`. */
  readonly you: string;
  /** First and second words on `plate`. */
  readonly plateInk: string;
  readonly plateInkQuiet: string;
  /** `waits` on `plate`. Where no amber reads there it is `plateInk`, and the word is bold. */
  readonly plateWaits: string;
  /** `waits` on `box` and `youLanding`, which are a step further off the page. */
  readonly boxWaits: string;
  /** The empty part of a bar; never words. */
  readonly rest: string;
  /** Code, on `surface` and on changed lines. */
  readonly keyword: string;
  readonly call: string;
  readonly quoted: string;
  readonly number: string;
  readonly type: string;
  /** Brackets, signs, comments. */
  readonly punctuation: string;
  /** The living star flows from this one through `accent` to `violet` and back. */
  readonly star: string;
}

/** One stable set per palette and terminal. */
const roleSets = new WeakMap<TuiTheme, Map<string, Roles>>();

export function rolesOf(theme: TuiTheme): Roles {
  const terminal = `${terminalGround.background ?? ""} ${terminalGround.colour ?? ""}`;
  const sets = roleSets.get(theme) ?? new Map<string, Roles>();
  if (sets.size === 0) roleSets.set(theme, sets);
  const roles = sets.get(terminal) ?? makeRoles(theme);
  sets.set(terminal, roles);
  return roles;
}

function makeRoles(theme: TuiTheme): Roles {
  const surface = theme.panel === "" ? undefined : theme.panel;
  const shown = shownHex(surface ?? "");
  const named = {
    hasColour: theme.accent !== "bold" && theme.accent !== TERMINAL_DEFAULT_FOREGROUND,
    text: theme.text,
    bright: theme.text,
    brightOnPage: theme.text,
    muted: theme.muted,
    dim: theme.dim,
    ice: theme.accentBright,
    accent: theme.signature ?? theme.accent,
    omega: theme.accent,
    violet: theme.highlight,
    good: theme.success,
    bad: theme.danger,
    waits: theme.warn,
    keyword: theme.codeKeyword ?? theme.highlight,
    call: theme.codeCall ?? theme.accent,
    quoted: theme.codeString ?? theme.success,
    number: theme.codeNumber ?? theme.warn,
    type: theme.codeType ?? theme.accentBright,
    punctuation: theme.codePunctuation ?? theme.muted,
    star: theme.accentBright
  };
  if (surface === undefined || shown === undefined) {
    const none = undefined;
    return {
      ...named, hasSurfaces: false, surface: none, raised: none, youBand: none, youLanding: none, box: none, plate: none, failed: none,
      added: none, addedWords: none, removed: none, removedWords: none, you: theme.userPrefix, plateInk: theme.text, plateInkQuiet: theme.text, plateWaits: theme.text, boxWaits: theme.warn, rest: theme.border
    };
  }
  const half: Half = relativeLuminance(shown) > 0.18 ? "light" : "dark";
  const isFixed = !surface.startsWith("#");
  const of = (name: keyof typeof TOKENS): string => TOKENS[name][isFixed ? (`${half}256` as const) : half];
  const depth: ColourDepth = isFixed ? "ansi256" : "truecolor";
  // The default look stands on the page; another theme has a surface of its own, and everything else is a step above that one.
  const measured = terminalGround.background === half ? terminalGround.colour?.toLowerCase() : undefined;
  // A palette that nobody has corrected yet stands on the ground it was drawn on.
  const page = theme.ground !== undefined || surface === TOKENS.surface[half] ? undefined : (measured ?? USUAL_PAGE[half]);
  const isLook = surfacesOn(page, half, depth).surface === surface;
  const on = surfacesOn(isLook ? page : shown, half, depth);
  const raised = theme.raised ?? surface;
  /** A word as the palette has it, where it reads on every surface it may stand on; else in the nearest lightness that does. */
  const word = (colour: string, ...fills: readonly string[]): string => {
    const [hex, grounds] = [shownHex(colour), fills.map((fill) => shownHex(fill)!)];
    if (hex === undefined || grounds.every((ground) => contrastRatio(hex, ground) >= 4.5)) return colour;
    return isFixed ? nearestFixedColour(hex, grounds, 4.5) : readableColour(hex, grounds, 4.5);
  };
  const pageGround = theme.ground ?? page ?? lookGround(half, depth);
  const steps = [surface, raised, on.message, on.landing, on.box, on.mark];
  const codeOn = [surface, on.added, on.removed, on.addedWords, on.removedWords];
  /** A colour that only some palettes have, else the one it is a kind of. */
  const own = (colour: string | undefined, instead: string, ...fills: readonly string[]): string => {
    if (colour === undefined || !colour.startsWith("#")) return word(instead, ...fills);
    return isFixed ? nearestFixedColour(colour, fills.map((fill) => shownHex(fill)!), 4.5) : word(colour, ...fills);
  };
  const waits = word(theme.warn, surface, raised, on.message);
  return {
    hasSurfaces: true,
    hasColour: true,
    surface,
    raised,
    youBand: on.message,
    youLanding: on.landing,
    box: on.box,
    plate: on.mark,
    failed: surface,
    added: on.added,
    addedWords: on.addedWords,
    removed: on.removed,
    removedWords: on.removedWords,
    text: word(theme.text === TERMINAL_DEFAULT_FOREGROUND ? of("text") : theme.text, ...steps, ...codeOn),
    bright: of("bright"),
    brightOnPage: theme.ground !== undefined ? of("bright") : theme.text,
    muted: word(theme.muted, ...steps),
    dim: word(theme.dim, surface, raised, on.message, on.landing, on.box),
    ice: word(theme.accentBright, pageGround, surface, raised),
    accent: own(theme.signature, theme.accent, pageGround, ...steps),
    omega: word(theme.accent, pageGround, ...steps),
    violet: word(theme.highlight, pageGround, surface, raised),
    good: word(theme.success, ...steps, on.added),
    bad: word(theme.danger, ...steps, on.removed),
    waits,
    // A skin or a chosen theme may have a colour of its own for the person.
    you: word(theme.userPrefix.startsWith("#") && !isFixed ? theme.userPrefix : of("mine"), on.message, on.landing, on.box),
    plateInk: word(of("ink"), on.mark),
    plateInkQuiet: word(isLook ? of("ink2") : theme.muted, on.mark),
    plateWaits: contrastRatio(shownHex(waits)!, shownHex(on.mark)!) >= 4.5 ? waits : isFixed ? word(of("ink"), on.mark) : word(theme.warn, on.mark),
    boxWaits: word(waits, on.landing, on.box),
    rest: of("rest"),
    keyword: own(theme.codeKeyword, theme.highlight, ...codeOn),
    call: own(theme.codeCall, theme.accent, ...codeOn),
    quoted: own(theme.codeString, theme.success, ...codeOn),
    number: own(theme.codeNumber, theme.warn, ...codeOn),
    type: own(theme.codeType, of("type"), ...codeOn),
    punctuation: own(theme.codePunctuation, theme.muted, ...codeOn),
    star: own(theme.signature === undefined ? undefined : TOKENS.star[half], theme.accentBright, pageGround, surface)
  };
}

/** What a picture says for a colour: `2;26;28;34` for `#1a1c22`, `5;234` for one of the 256. */
function codeOf(colour: string | boolean | undefined): string | undefined {
  if (typeof colour !== "string") return undefined;
  const fixed = /^ansi256\((\d+)\)$/u.exec(colour)?.[1];
  if (fixed !== undefined) return `5;${fixed}`;
  return /^#[\da-f]{6}$/iu.test(colour) ? `2;${[1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16)).join(";")}` : undefined;
}

/**
 * Painted rows in the colours of another palette of the same look: the last words of a chat that had a ground of its own stand in the
 * shell, on the terminal's background.
 */
export function inColoursOf(painted: string, from: TuiTheme, to: TuiTheme): string {
  if (from === to) return painted;
  const [before, after] = [rolesOf(from), rolesOf(to)];
  const codes = new Map<string, string>();
  for (const role of Object.keys(before) as (keyof Roles)[]) {
    const [old, own] = [codeOf(before[role]), codeOf(after[role])];
    if (old !== undefined && own !== undefined && old !== own && !codes.has(old)) codes.set(old, own);
  }
  return painted.replace(/(?<=\x1b\[[34]8;)(?:2;\d+;\d+;\d+|5;\d+)(?=m)/gu, (code) => codes.get(code) ?? code);
}

/** `/theme terminal`: the default look on the terminal's own background. */
export const TERMINALS_OWN = "terminal";

/** The table behind a name, before any correction for the terminal (`omega theme --json` reports its colours). */
export function paletteTable(name: string, { background: half }: TerminalGround = terminalGround): TuiTheme {
  const chosen = resolveCustomTheme(name) ?? resolveDesignerTheme(name);
  if (chosen !== undefined) return chosen;
  switch (name.toLowerCase()) {
    case "auto":
    case TERMINALS_OWN:
      return half === "light" ? lightTuiTheme : half === "dark" ? defaultTuiTheme : neutralTuiTheme;
    case "light":
      return lightTuiTheme;
    case "forge": // follows the same light/dark detection `auto` uses
      return half === "light" ? forgeLightTuiTheme : forgeTuiTheme;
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

/** The star of the chat, filling and emptying. Menlo and most other fonts have these signs; Menlo has no braille at all and drew a box. */
export const TUI_SPINNER_FRAMES = ["◇", "◈", "◆", "◈"] as const;

/**
 * Selectable busy-indicator styles (ST7, `/indicator`). All single-width frames so the surrounding
 * layout never shifts as the spinner animates. `star` is the default.
 */
/** Refined Future AGI 4-pointed star shimmer spinner (`✧✦✶✦`). */
export const FUTURE_AGI_STAR_SPINNER = ["✧", "✦", "✶", "✴", "✶", "✦"] as const;

export const SPINNER_STYLES: Readonly<Record<string, readonly string[]>> = {
  star: FUTURE_AGI_STAR_SPINNER,
  braille: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
  line: ["|", "/", "-", "\\"],
  arc: ["◜", "◠", "◝", "◞", "◡", "◟"],
  circle: ["◴", "◷", "◶", "◵"],
  bounce: ["⠁", "⠂", "⠄", "⠂"],
  dots: ["·", "•", "●", "•"],
  pulse: ["○", "◎", "◉", "●", "◉", "◎"]
};

export const SPINNER_STYLE_NAMES = Object.keys(SPINNER_STYLES);

/** Resolve a spinner style by name; unknown names fall back to the default. */
export function resolveSpinnerFrames(name: string): readonly string[] {
  return SPINNER_STYLES[name.toLowerCase()] ?? TUI_SPINNER_FRAMES;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { contrastRatio, lookGround, nearestFixedColour, readableColour, readablePalette, relativeLuminance, shownHex, surfacesOn, type ColourDepth, type TerminalGround } from "./readable-palette.js";
import { canHaveGround, groundWorn } from "./own-ground.js";
