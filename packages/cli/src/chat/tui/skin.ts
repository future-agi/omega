/**
 * Skins (T2) — named BRANDING presets that ride ON TOP of the base light/dark palette. A `/theme` picks the
 * whole color system (aurora / light / plain / …); a `/skin` restyles only the product's *signature accents* —
 * the banner mark + wordmark shown by Branding, plus the three accent hues and the user's voice color — so an
 * operator can rebrand the surface without swapping the entire palette. Kept as pure data + a pure resolver so
 * it is fully unit-testable and composes with any theme via `applySkin(theme, skin)`.
 */
import { readableOnThisTerminal, TERMINAL_DEFAULT_FOREGROUND, type TuiTheme } from "./theme.js";

/** The theme tokens a skin is allowed to restyle — the branding accents, NOT the whole palette (that's `/theme`). */
export type TuiSkinOverrides = Partial<Pick<TuiTheme, "brand" | "accent" | "accentBright" | "highlight" | "userPrefix" | "glow">>;

export interface TuiSkin {
  /** The slug typed after `/skin` (lowercase). */
  readonly name: string;
  /** Human label for the picker/receipt. */
  readonly label: string;
  /** One-line description surfaced by `/skin` (no name → list). */
  readonly description: string;
  /** The banner glyph rendered before the wordmark (Branding). A skin may rebrand it (e.g. ASCII-safe). */
  readonly mark: string;
  /** The wordmark rendered by Branding. */
  readonly wordmark: string;
  /** Branding-accent overrides merged onto the active theme. */
  readonly overrides: TuiSkinOverrides;
}

/** The canonical mark + wordmark (the default identity a skin overrides). Shared so Branding + skins stay in sync. */
export const DEFAULT_SKIN_MARK = "Ω ";
export const DEFAULT_SKIN_WORDMARK = "OMEGA";

/**
 * The shipped skins. `default` is the identity (no overrides → the active theme's own accents). `mono` is an ASCII-safe
 * mark with no colour code: brand + prefix in the terminal's own foreground, accents bold, glow dim (never `white`, which
 * vanishes on a light terminal); `neon` supercharges the accents (electric signage); `paper` mutes them to ink-on-paper.
 */
export const TUI_SKINS: readonly TuiSkin[] = [
  {
    name: "default",
    label: "Default",
    description: "the signature aurora accents of the active theme",
    mark: DEFAULT_SKIN_MARK,
    wordmark: DEFAULT_SKIN_WORDMARK,
    overrides: {}
  },
  {
    name: "mono",
    label: "Mono",
    description: "hueless, ASCII-safe banner — clean copy-paste, logs, accessibility",
    mark: "> ",
    wordmark: DEFAULT_SKIN_WORDMARK,
    overrides: { brand: TERMINAL_DEFAULT_FOREGROUND, accent: "bold", accentBright: "bold", highlight: "bold", userPrefix: TERMINAL_DEFAULT_FOREGROUND, glow: "dim" }
  },
  {
    name: "neon",
    label: "Neon",
    description: "electric-signage accents — supercharged brand + user voice",
    mark: DEFAULT_SKIN_MARK,
    wordmark: DEFAULT_SKIN_WORDMARK,
    overrides: { brand: "#39ff14", accent: "#00e5ff", accentBright: "#5cffff", highlight: "#ff2fb9", userPrefix: "#faff00", glow: "#39ff14" }
  },
  {
    name: "paper",
    label: "Paper",
    description: "muted ink-on-paper register — calm, low-chroma accents",
    mark: DEFAULT_SKIN_MARK,
    wordmark: DEFAULT_SKIN_WORDMARK,
    overrides: { brand: "#3f3f46", accent: "#52525b", accentBright: "#71717a", highlight: "#6d28d9", userPrefix: "#9d174d", glow: "#a1a1aa" }
  }
];

/** The default skin's slug (identity). */
export const DEFAULT_SKIN_NAME = "default";

/** Every selectable `/skin` name (single-sourced so the slash command + help stay in sync). */
export const SKIN_NAMES: readonly string[] = TUI_SKINS.map((s) => s.name);

/** Resolve a skin by name (case-insensitive). Returns `undefined` for an unknown name so callers can error. */
export function resolveSkin(name: string): TuiSkin | undefined {
  const lc = name.toLowerCase();
  return TUI_SKINS.find((s) => s.name === lc);
}

/**
 * Overlay a skin's branding accents onto a theme, returning a NEW theme (pure — the input is never mutated). The
 * base theme supplies every token; the skin overrides only its declared branding accents, in a lightness that reads
 * on this terminal. `default` (empty overrides) returns a value-equal copy of the base theme.
 */
export function applySkin(theme: TuiTheme, skin: TuiSkin): TuiTheme {
  return readableOnThisTerminal({ ...theme, ...skin.overrides });
}
