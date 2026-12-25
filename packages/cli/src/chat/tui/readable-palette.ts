import type { TuiTheme } from "./theme.js";

/**
 * Every colour a palette draws can be read on the ground it is drawn on.
 *
 * A palette is a table of colours chosen for one look. The terminal under it is not in that table: a grey that reads
 * on pure black vanishes on a dark grey window, and a terminal without 24-bit colour does not draw the hex at all, it
 * draws the nearest colour it has. So the table is corrected ONCE, when the palette is chosen ({@link readablePalette}),
 * and no component has to think about it.
 *
 * What it promises, by the WCAG contrast ratio ({@link MINIMUM_CONTRAST}): words reach 4.5 to 1, hints included, and
 * frames 3 to 1, on the palette's own panel and on the terminal's background. Secondary text asks for more than a hint
 * and body text for more than both, so the order of weight survives the correction. A colour that already reads stays
 * as it is; any other keeps its hue and moves in lightness, no further than it must.
 *
 * Where nothing is known of the background, no grey reads on black, on white and on the dark greys between them, so body
 * text, secondary text and hints are the terminal's own text colour. Accents, warnings and the lines of a diff keep their
 * hue, at 4.5 to 1 on black and on white; on a dark grey they come to about 3 to 1.
 *
 * What must step back does so by its colour alone. The terminal's faint attribute (SGR 2) halves whatever colour it
 * finds, so a component never adds it to a colour (`no-dimmed-colour.test.ts` holds that).
 */

/** How the terminal draws a colour: the exact hex, the nearest of the 256 fixed ones, or one of its own sixteen. */
export type ColourDepth = "truecolor" | "ansi256" | "ansi16";

/** What is known of the terminal's background: which half it is in, and its colour when the terminal said so. */
export interface TerminalGround {
  readonly background?: "light" | "dark" | undefined;
  /** `#rrggbb`, only ever a measurement. */
  readonly colour?: string | undefined;
}

type Role = "text" | "secondary" | "hint" | "word" | "frame";

/** The least contrast each role is drawn with. `word` is any coloured word: an accent, a warning, an error. */
export const MINIMUM_CONTRAST: Readonly<Record<Role, number>> = {
  text: 7,
  secondary: 5.8,
  hint: 4.5,
  word: 4.5,
  frame: 3,
};

/** How much more contrast secondary text has than a hint, so that one is seen to step back behind the other. */
const SECONDARY_OVER_HINT = 1.2;

/** The role of every colour the chat draws. The designer themes' badge, code and diff tables are drawn nowhere. */
export const TOKEN_ROLES: Readonly<Record<string, Role>> = {
  text: "text",
  fg: "text",
  muted: "secondary",
  dim: "hint",
  brand: "word",
  userPrefix: "word",
  accent: "word",
  accentBright: "word",
  highlight: "word",
  success: "word",
  warn: "word",
  danger: "word",
  ctxGood: "word",
  ctxWarn: "word",
  ctxBad: "word",
  activeBadge: "word",
  border: "frame",
  glow: "frame",
  modalBorder: "frame",
};

/** The fills text is drawn on. */
const FILL_TOKENS = ["panel", "canvas", "surface", "modalBg", "codeBg", "badgeBg"] as const;

/**
 * The backgrounds a colour must read on once "dark" or "light" is known: plain black and the grey windows of the common
 * editors and terminals (`#1e1e1e`, `#282c34`); plain white and the cream of the paper-like light schemes. An ordinary
 * start knows no more than that; a measured colour outside them is one more ground.
 */
export const USUAL_GROUNDS: Readonly<Record<"light" | "dark", readonly string[]>> = {
  dark: ["#000000", "#1e1e1e", "#282c34"],
  light: ["#ffffff", "#fdf6e3"],
};
/** Nothing is known: a hue must read on black and on white. Greys are not drawn at all there. */
export const UNKNOWN_GROUNDS: readonly string[] = ["#000000", "#ffffff"];

const HEX = /^#[0-9a-f]{6}$/iu;
const FIXED_COLOUR = /^ansi256\((\d+)\)$/u;

const channelsOf = (hex: string): [number, number, number] =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
const hexOf = (channels: readonly number[]): string =>
  `#${channels
    .map((channel) =>
      Math.round(Math.min(1, Math.max(0, channel)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
const linear = (channel: number): number =>
  channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

export function relativeLuminance(hex: string): number {
  const [r, g, b] = channelsOf(hex);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The WCAG contrast ratio of two `#rrggbb` colours, 1 to 21. */
export function contrastRatio(one: string, other: string): number {
  const [hi, lo] = [relativeLuminance(one), relativeLuminance(other)].sort((a, b) => b - a) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
}

/** The contrast on the ground where it is lowest. */
const lowestContrast = (hex: string, grounds: readonly string[]): number =>
  Math.min(...grounds.map((ground) => contrastRatio(hex, ground)));

/** The same colour at another lightness (HSL), its hue and saturation kept. */
function atLightness(hex: string, move: number): string | undefined {
  const [r, g, b] = channelsOf(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const next = lightness + move;
  if (next < 0 || next > 1) return undefined;
  const spread = max - min;
  if (spread === 0) return hexOf([next, next, next]);
  const saturation = spread / (1 - Math.abs(2 * lightness - 1));
  const sector =
    max === r
      ? ((g - b) / spread + 6) % 6
      : max === g
        ? (b - r) / spread + 2
        : (r - g) / spread + 4;
  const chroma = saturation * (1 - Math.abs(2 * next - 1));
  const channel = (offset: number): number => {
    const k = (offset + sector) % 6;
    return next - chroma / 2 + chroma * Math.max(0, Math.min(k, 4 - k, 1));
  };
  // Red leads at sector 0, green at 2, blue at 4: each channel is the same ramp read from its own start.
  return hexOf([channel(2), channel(0), channel(4)]);
}

/**
 * The nearest lightness of `hex` that has at least `minimum` contrast on every ground. Where no lightness reaches it
 * (black and white at once leave one narrow band), 4.5 is asked instead, and failing that the best there is.
 */
export function readableColour(hex: string, grounds: readonly string[], minimum: number): string {
  if (lowestContrast(hex, grounds) >= minimum) return hex;
  let best = hex;
  let bestContrast = lowestContrast(hex, grounds);
  for (let step = 1; step <= 255; step += 1) {
    for (const move of [step / 255, -step / 255]) {
      const next = atLightness(hex, move);
      if (next === undefined) continue;
      const contrast = lowestContrast(next, grounds);
      if (contrast >= minimum) return next;
      if (contrast > bestContrast) [best, bestContrast] = [next, contrast];
    }
  }
  return minimum > 4.5 ? readableColour(hex, grounds, 4.5) : best;
}

/** What `ansi256(n)` looks like; the numbers from 16 on are the same in every terminal, the first sixteen are not. */
export function fixedColourHex(index: number): string {
  if (index >= 232) return hexOf(Array.from({ length: 3 }, () => (8 + 10 * (index - 232)) / 255));
  const steps = [0, 95, 135, 175, 215, 255];
  const at = index - 16;
  return hexOf(
    [steps[Math.floor(at / 36)]!, steps[Math.floor(at / 6) % 6]!, steps[at % 6]!].map(
      (step) => step / 255,
    ),
  );
}

/** A colour's place in OKLab, where equal distances look about equally different. */
function perceived(hex: string): readonly [number, number, number] {
  const [r, g, b] = channelsOf(hex).map(linear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

let fixedColours:
  | readonly {
      readonly index: number;
      readonly hex: string;
      readonly place: readonly [number, number, number];
    }[]
  | undefined;

/** The fixed colour that looks most like `hex` among those with `minimum` contrast on every ground, as `ansi256(n)`. */
function nearestFixedColour(hex: string, grounds: readonly string[], minimum: number): string {
  fixedColours ??= Array.from({ length: 240 }, (_, at) => {
    const shown = fixedColourHex(at + 16);
    return { index: at + 16, hex: shown, place: perceived(shown) };
  });
  const wanted = perceived(hex);
  const away = (place: readonly [number, number, number]): number =>
    Math.hypot(place[0] - wanted[0], 2 * (place[1] - wanted[1]), 2 * (place[2] - wanted[2]));
  const readable =
    grounds.length === 0
      ? fixedColours
      : fixedColours.filter((colour) => lowestContrast(colour.hex, grounds) >= minimum);
  if (readable.length === 0) return minimum > 4.5 ? nearestFixedColour(hex, grounds, 4.5) : hex;
  const nearest = readable.reduce((one, other) =>
    away(other.place) < away(one.place) ? other : one,
  );
  return `ansi256(${nearest.index})`;
}

/**
 * A terminal with sixteen colours chooses their shades itself, and a hex becomes the nearest of them: a mid grey turns
 * into its black, which is the background of half the terminals. "Bright black" is no way out: several schemes draw it
 * as the background too. So greys become the terminal's own text colour and the accents one of its hues that reads on
 * that ground (no hue does on both, so an unknown ground gets weight alone).
 */
const SIXTEEN: Readonly<
  Record<
    "light" | "dark" | "unknown",
    { readonly accent: string; readonly warn: string; readonly danger: string }
  >
> = {
  dark: { accent: "cyan", warn: "yellow", danger: "redBright" },
  light: { accent: "blue", warn: "magenta", danger: "red" },
  unknown: { accent: "bold", warn: "bold", danger: "bold" },
};

function sixteenColour(token: string, hues: (typeof SIXTEEN)["dark"]): string {
  switch (token) {
    case "warn":
    case "ctxWarn":
      return hues.warn;
    case "danger":
    case "ctxBad":
      return hues.danger;
    case "accent":
    case "accentBright":
    case "highlight":
    case "success":
    case "ctxGood":
    case "activeBadge":
    case "glow":
    case "modalBorder":
      return hues.accent;
    default:
      return ""; // text, secondary, hints, names, borders: the terminal's own text colour
  }
}

/** Which half of the terminals a palette was drawn for: what it says, else what its panel says. */
function drawnFor(palette: TuiTheme): "light" | "dark" | undefined {
  const named = Object.hasOwn(palette, "appearance")
    ? (palette as { readonly appearance?: unknown }).appearance
    : undefined;
  if (named === "light" || named === "dark") return named;
  const panel = shownHex(palette.panel ?? "");
  return panel === undefined ? undefined : relativeLuminance(panel) > 0.18 ? "light" : "dark";
}

/**
 * `palette` as it is drawn on this terminal. The same object when nothing had to change.
 *
 * On a terminal of the other half (a dark theme in a light window) its fills go, because the terminal's own text
 * colour would vanish on them, and its colours move to the side that reads. An unknown background is taken to be the
 * one the palette was drawn for: somebody chose it.
 */
export function readablePalette(
  palette: TuiTheme,
  terminal: TerminalGround,
  depth: ColourDepth = "truecolor",
): TuiTheme {
  const own = drawnFor(palette);
  const half = terminal.background ?? own;
  const next: Record<string, unknown> = { ...palette };
  const colourOf = (token: string): string | undefined => {
    const value = Object.hasOwn(next, token) ? next[token] : undefined;
    return typeof value === "string" && HEX.test(value) ? value : undefined;
  };
  const isColour = (token: string): boolean => colourOf(token) !== undefined;

  if ((half !== own && own !== undefined) || depth === "ansi16") {
    for (const token of FILL_TOKENS) if (isColour(token)) next[token] = "";
    for (const token of ["text", "fg"]) if (isColour(token)) next[token] = ""; // it was drawn for the fill that is gone
    if (palette.panel !== undefined) delete next.panel;
    if (Object.hasOwn(palette, "appearance")) next.appearance = half;
  }
  const words = Object.keys(TOKEN_ROLES)
    .filter(isColour)
    .sort(
      (one, other) => Number(TOKEN_ROLES[other] === "hint") - Number(TOKEN_ROLES[one] === "hint"),
    );
  if (depth === "ansi16") {
    for (const token of words) next[token] = sixteenColour(token, SIXTEEN[half ?? "unknown"]);
  } else {
    for (const token of depth === "ansi256" ? FILL_TOKENS : []) {
      const fill = colourOf(token);
      if (fill !== undefined) next[token] = nearestFixedColour(fill, [], 0);
    }
    // The usual grounds count beside a measured one: a theme looks the same in every start, whether the terminal was asked or not.
    const around =
      half === undefined
        ? UNKNOWN_GROUNDS
        : [...USUAL_GROUNDS[half], ...(terminal.colour === undefined ? [] : [terminal.colour])];
    const panel = shownHex(typeof next.panel === "string" ? next.panel : "");
    const grounds = panel === undefined ? around : [panel, ...around];
    for (const token of words) {
      const role = TOKEN_ROLES[token]!;
      // No grey reads on black, on white and on the dark greys between them: where nothing is known, greys are the terminal's own text colour.
      if (half === undefined && (role === "text" || role === "secondary" || role === "hint")) {
        next[token] = "";
        continue;
      }
      // the hints first: secondary text keeps a step above them, whatever they came to
      const hint = TOKEN_ROLES[token] === "secondary" ? shownHex(String(next.dim)) : undefined;
      const minimum = Math.max(
        MINIMUM_CONTRAST[TOKEN_ROLES[token]!],
        hint === undefined ? 0 : lowestContrast(hint, grounds) * SECONDARY_OVER_HINT,
      );
      const colour = colourOf(token)!;
      next[token] =
        depth === "ansi256"
          ? nearestFixedColour(colour, grounds, minimum)
          : readableColour(colour, grounds, minimum);
    }
  }
  const same = Object.keys(palette).every(
    (token) => next[token] === (palette as unknown as Record<string, unknown>)[token],
  );
  return same ? palette : (next as unknown as TuiTheme);
}

/** The `#rrggbb` a colour value is shown as, or `undefined` for one only the terminal knows. */
export function shownHex(colour: string): string | undefined {
  if (HEX.test(colour)) return colour;
  const index = FIXED_COLOUR.exec(colour)?.[1];
  return index === undefined || Number(index) < 16 ? undefined : fixedColourHex(Number(index));
}
