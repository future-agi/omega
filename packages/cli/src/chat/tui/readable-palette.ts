import type { TuiTheme } from "./theme.js";
import { chosenFixedColour, OWN_HUE, PAPER, SHADES, TOKENS, USUAL_PAGE, type Half, type Shade } from "./theme-tokens.js";

/**
 * Every colour a palette draws can be read on the ground it is drawn on.
 *
 * A palette is a table of colours chosen for one look. The terminal under it is not in that table: a grey that reads
 * on pure black vanishes on a dark grey window, and a terminal without 24-bit colour does not draw the hex at all, it
 * draws the nearest colour it has. So the table is corrected ONCE, when the palette is chosen ({@link readablePalette}),
 * and no component has to think about it.
 *
 * What it promises, by the WCAG contrast ratio ({@link MINIMUM_CONTRAST}): words reach 4.5 to 1, hints included, and
 * frames 2 to 1 (a frame only orders what it holds), on the palette's own panel and on the terminal's background. Secondary text asks for more than a hint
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
  /** The window has the ground of the default look, not the terminal's own background (own-ground.ts). */
  readonly isLooks?: boolean;
}

type Role = "text" | "secondary" | "hint" | "word" | "frame";

/** The least contrast each role is drawn with. `word` is any coloured word: an accent, a warning, an error. */
export const MINIMUM_CONTRAST: Readonly<Record<Role, number>> = {
  text: 7,
  secondary: 5.8,
  hint: 4.5,
  word: 4.5,
  frame: 2,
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
  signature: "word",
  code: "word",
  codeKeyword: "word",
  codeCall: "word",
  codeString: "word",
  codeNumber: "word",
  codeType: "word",
  codePunctuation: "hint",
  thinkingCode: "hint",
  border: "frame",
  glow: "frame",
  modalBorder: "frame",
};

/** The fills drawn only where the terminal is known to be the palette's own half. */
const BAND_TOKENS = ["messageBand", "diffAdded", "diffRemoved"] as const;
/** The fills text is drawn on. */
const FILL_TOKENS = ["panel", "raised", "canvas", "surface", "modalBg", "codeBg", "badgeBg", ...BAND_TOKENS] as const;
/** The same bands among the 256 fixed colours, chosen by eye: the nearest one to a dark green and to a dark red is the same grey. */
const FIXED_BANDS: Readonly<Record<"light" | "dark", Readonly<Record<(typeof BAND_TOKENS)[number], number>>>> = {
  dark: { messageBand: 237, diffAdded: 22, diffRemoved: 52 },
  light: { messageBand: 254, diffAdded: 194, diffRemoved: 224 },
};
/** The band a word stands on beside the panel: the sign and the count of an added line, of a removed one, and the message band. */
const ALSO_ON: Readonly<Record<string, string>> = {
  success: "diffAdded",
  danger: "diffRemoved",
  accent: "messageBand",
};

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

const hexNibble = (code: number): number =>
  code <= 57 ? code - 48 : code <= 70 ? code - 55 : code - 87;

const byteAt = (hex: string, offset: number): number =>
  hex.length === 7 && hex.charCodeAt(0) === 35
    ? (hexNibble(hex.charCodeAt(offset)) << 4) | hexNibble(hex.charCodeAt(offset + 1))
    : Number.parseInt(hex.slice(offset, offset + 2), 16);

const clampByte = (channel: number): number =>
  Math.round(Math.min(1, Math.max(0, channel)) * 255);

const byteHex = (byte: number): string => byte.toString(16).padStart(2, "0");

const hexOfBytes = (r: number, g: number, b: number): string =>
  `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;

const channelsOf = (hex: string): [number, number, number] => [
  byteAt(hex, 1) / 255,
  byteAt(hex, 3) / 255,
  byteAt(hex, 5) / 255,
];

const hexOf = (channels: readonly number[]): string =>
  hexOfBytes(clampByte(channels[0]!), clampByte(channels[1]!), clampByte(channels[2]!));

const LINEAR_LUT = Float64Array.from({ length: 256 }, (_, i) => {
  const channel = i / 255;
  return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
});

const luminanceOfBytes = (r: number, g: number, b: number): number =>
  0.2126 * LINEAR_LUT[r]! + 0.7152 * LINEAR_LUT[g]! + 0.0722 * LINEAR_LUT[b]!;

const contrastOfLuminance = (a: number, b: number): number =>
  a > b ? (a + 0.05) / (b + 0.05) : (b + 0.05) / (a + 0.05);

const lowestLuminanceContrast = (luminance: number, groundLums: readonly number[]): number => {
  let lowest = Infinity;
  for (let i = 0; i < groundLums.length; i += 1) {
    const ratio = contrastOfLuminance(luminance, groundLums[i]!);
    if (Number.isNaN(ratio) || ratio < lowest) lowest = ratio;
  }
  return lowest;
};

export function relativeLuminance(hex: string): number {
  return luminanceOfBytes(byteAt(hex, 1), byteAt(hex, 3), byteAt(hex, 5));
}

/** The WCAG contrast ratio of two `#rrggbb` colours, 1 to 21. */
export function contrastRatio(one: string, other: string): number {
  return contrastOfLuminance(relativeLuminance(one), relativeLuminance(other));
}

/** The contrast on the ground where it is lowest. */
const lowestContrast = (hex: string, grounds: readonly string[]): number =>
  lowestLuminanceContrast(
    relativeLuminance(hex),
    grounds.map((ground) => relativeLuminance(ground)),
  );

/**
 * The nearest lightness of `hex` that has at least `minimum` contrast on every ground. Where no lightness reaches it
 * (black and white at once leave one narrow band), 4.5 is asked instead, and failing that the best there is.
 */
export function readableColour(hex: string, grounds: readonly string[], minimum: number): string {
  const groundLums = grounds.map(relativeLuminance);
  const initialLum = relativeLuminance(hex);
  const initialContrast = lowestLuminanceContrast(initialLum, groundLums);
  if (initialContrast >= minimum) return hex;

  const [r, g, b] = channelsOf(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const spread = max - min;
  const saturation = spread === 0 ? 0 : spread / (1 - Math.abs(2 * lightness - 1));
  const sector =
    spread === 0
      ? 0
      : max === r
        ? ((g - b) / spread + 6) % 6
        : max === g
          ? (b - r) / spread + 2
          : (r - g) / spread + 4;

  let best = hex;
  let bestContrast = initialContrast;
  let first45: string | undefined = minimum > 4.5 && initialContrast >= 4.5 ? hex : undefined;

  for (let step = 1; step <= 255; step += 1) {
    const delta = step / 255;
    for (let dir = 0; dir < 2; dir += 1) {
      const next = lightness + (dir === 0 ? delta : -delta);
      if (next < 0 || next > 1) continue;
      let r8: number;
      let g8: number;
      let b8: number;
      if (spread === 0) {
        r8 = g8 = b8 = clampByte(next);
      } else {
        const chroma = saturation * (1 - Math.abs(2 * next - 1));
        const halfChroma = chroma / 2;
        const k2 = (2 + sector) % 6;
        const k0 = sector % 6;
        const k4 = (4 + sector) % 6;
        // Red leads at sector 0, green at 2, blue at 4: each channel is the same ramp read from its own start.
        r8 = clampByte(next - halfChroma + chroma * Math.max(0, Math.min(k2, 4 - k2, 1)));
        g8 = clampByte(next - halfChroma + chroma * Math.max(0, Math.min(k0, 4 - k0, 1)));
        b8 = clampByte(next - halfChroma + chroma * Math.max(0, Math.min(k4, 4 - k4, 1)));
      }
      const contrast = lowestLuminanceContrast(luminanceOfBytes(r8, g8, b8), groundLums);
      if (contrast >= minimum) return hexOfBytes(r8, g8, b8);
      if (first45 === undefined && minimum > 4.5 && contrast >= 4.5) first45 = hexOfBytes(r8, g8, b8);
      if (contrast > bestContrast) {
        bestContrast = contrast;
        best = hexOfBytes(r8, g8, b8);
      }
    }
  }
  return first45 ?? best;
}

/** The hue of a window and how strong it is, never stronger than a quiet surface may be; a plain grey one gets a breath of the look's own. */
function hueOf(page: string, half: Half): readonly [number, number] {
  const [r, g, b] = channelsOf(page);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const spread = max - min;
  const strength = spread === 0 ? 0 : spread / (1 - Math.abs(2 * lightness - 1));
  if (strength <= 0.06 || lightness <= 0.02 || lightness >= 0.98) return [OWN_HUE.hue, OWN_HUE.strength[half]];
  const sector = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return [sector * 60, Math.min(strength, 0.3)];
}

/** A light page with a colour of paper, as Solarized Light and Gruvbox Light have it. */
function isPaper(page: string, half: Half): boolean {
  const [hue, strength] = hueOf(page, half);
  return half === "light" && hue >= PAPER.from && hue <= PAPER.to && strength >= PAPER.strengthFrom;
}

/** The same paper a little darker: all three colours by the same factor. */
function darkerPaper(page: string, off: number): string {
  const [r, g, b] = channelsOf(page);
  const pageLum = relativeLuminance(page);
  for (let factor = 999; factor > 0; factor -= 1) {
    const r8 = clampByte((r * factor) / 1000);
    const g8 = clampByte((g * factor) / 1000);
    const b8 = clampByte((b * factor) / 1000);
    if (contrastOfLuminance(luminanceOfBytes(r8, g8, b8), pageLum) >= off) return hexOfBytes(r8, g8, b8);
  }
  return page;
}

/** The first shade that stands far enough off `page`: lighter on a dark one, darker on a light one. */
export function shadeOn(page: string, { off, hue, strength }: Shade, half: Half): string {
  if (hue === undefined && isPaper(page, half)) return darkerPaper(page, off[half]);
  const [own, much] = hue === undefined || strength === undefined ? hueOf(page, half) : [hue, strength[half]];
  const isLighter = half === "dark";
  const pageLum = relativeLuminance(page);
  const target = off[half];
  const baseHue = own / 30;
  for (let step = 0; step < 1000; step += 1) {
    const lightness = isLighter ? step / 1000 : 1 - step / 1000;
    const chroma = much * Math.min(lightness, 1 - lightness);
    const k0 = baseHue % 12;
    const k8 = (8 + baseHue) % 12;
    const k4 = (4 + baseHue) % 12;
    const r8 = clampByte(lightness - chroma * Math.max(-1, Math.min(k0 - 3, 9 - k0, 1)));
    const g8 = clampByte(lightness - chroma * Math.max(-1, Math.min(k8 - 3, 9 - k8, 1)));
    const b8 = clampByte(lightness - chroma * Math.max(-1, Math.min(k4 - 3, 9 - k4, 1)));
    const lum = luminanceOfBytes(r8, g8, b8);
    if (lum > pageLum === isLighter && contrastOfLuminance(lum, pageLum) >= target) {
      return hexOfBytes(r8, g8, b8);
    }
  }
  return page;
}

/** The ground of the default look, as this terminal shows it. */
export const lookGround = (half: Half, depth: ColourDepth): string =>
  depth === "ansi256" ? shownHex(TOKENS.page[`${half}256`])! : TOKENS.page[half];

/** What things stand on in the default look, for one background. */
export type Surfaces = Readonly<Record<keyof typeof SHADES, string>>;
const surfaceSets = new Map<string, Surfaces>();

/**
 * The surfaces of the default look on a window with this background: the ones of the table on its own ground (`undefined`), on every other
 * one the same small steps in the colour of that window. Among the 256 fixed colours they are the next greys: there the sign and the number of a line say
 * what changed, and the changed words are bold.
 */
export function surfacesOn(page: string | undefined, half: Half, depth: ColourDepth = "truecolor"): Surfaces {
  const name = `${page ?? "its own"} ${half} ${depth}`;
  let set = surfaceSets.get(name);
  if (set === undefined) {
    if (surfaceSets.size > 50) surfaceSets.clear();
    set = makeSurfaces(page, half, depth);
    surfaceSets.set(name, set);
  }
  return set;
}

function makeSurfaces(page: string | undefined, half: Half, depth: ColourDepth): Surfaces {
  const isFixed = depth === "ansi256";
  const kinds = Object.keys(SHADES) as (keyof Surfaces)[];
  const each = (make: (kind: keyof Surfaces) => string): Surfaces =>
    Object.fromEntries(kinds.map((kind) => [kind, make(kind)])) as Record<keyof Surfaces, string>;
  const ofTable = (kind: keyof Surfaces): string => TOKENS[kind][isFixed ? (`${half}256` as const) : half];
  if (page === undefined) return each(ofTable);
  if (isFixed) {
    const isLighter = half === "dark";
    const greys = Array.from({ length: 24 }, (_, at) => (isLighter ? 232 + at : 255 - at));
    const first = greys.findIndex((grey) => {
      const shown = fixedColourHex(grey);
      return relativeLuminance(shown) > relativeLuminance(page) === isLighter && contrastRatio(shown, page) >= 1.05;
    });
    const grey = (step: number): string => `ansi256(${greys[Math.min(greys.length - 1, Math.max(0, first) + step)]!})`;
    const steps = new Map<keyof Surfaces, number>([["message", 1], ["box", 2], ["landing", 2], ["mark", 3], ["addedWords", 3], ["removedWords", 3]]);
    return each((kind) => (isLighter || !kind.endsWith("Words") ? grey(steps.get(kind) ?? 0) : ofTable(kind)));
  }
  const on = (ground: string, kind: keyof Surfaces): string => shadeOn(ground, SHADES[kind], half);
  const surface = on(page, "surface");
  const [added, removed] = [on(surface, "added"), on(surface, "removed")];
  const lies = new Map<keyof Surfaces, string>([["added", surface], ["removed", surface], ["addedWords", added], ["removedWords", removed]]);
  return each((kind) => on(lies.get(kind) ?? page, kind));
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
  const r = LINEAR_LUT[byteAt(hex, 1)]!;
  const g = LINEAR_LUT[byteAt(hex, 3)]!;
  const b = LINEAR_LUT[byteAt(hex, 5)]!;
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
      readonly luminance: number;
      readonly place: readonly [number, number, number];
    }[]
  | undefined;

/**
 * The fixed colour for `hex` with `minimum` contrast on every ground, as `ansi256(n)`: the one that was chosen for it, where it
 * reads, else the one that looks most like it.
 */
export function nearestFixedColour(hex: string, grounds: readonly string[], minimum: number): string {
  const chosen = chosenFixedColour(hex);
  if (chosen !== undefined && (grounds.length === 0 || lowestContrast(shownHex(chosen)!, grounds) >= Math.min(minimum, 4.5)))
    return chosen;
  fixedColours ??= Array.from({ length: 240 }, (_, at) => {
    const shown = fixedColourHex(at + 16);
    return { index: at + 16, hex: shown, luminance: relativeLuminance(shown), place: perceived(shown) };
  });
  const wanted = perceived(hex);
  const w0 = wanted[0];
  const w1 = wanted[1];
  const w2 = wanted[2];
  const groundLums = grounds.map(relativeLuminance);
  const groundCount = groundLums.length;
  let bestIndex = -1;
  let bestDist = Infinity;
  let best45Index = -1;
  let best45Dist = Infinity;
  const check45 = minimum > 4.5;

  for (let i = 0; i < fixedColours.length; i += 1) {
    const colour = fixedColours[i]!;
    const lc = colour.luminance;
    let passesMin = true;
    let passes45 = check45;
    for (let j = 0; j < groundCount; j += 1) {
      const lg = groundLums[j]!;
      const ratio = contrastOfLuminance(lc, lg);
      if (!(ratio >= minimum)) {
        passesMin = false;
        if (!passes45 || !(ratio >= 4.5)) {
          passes45 = false;
          break;
        }
      }
    }
    if (!passesMin && !passes45) continue;
    const dist = Math.hypot(
      colour.place[0] - w0,
      2 * (colour.place[1] - w1),
      2 * (colour.place[2] - w2),
    );
    if (passesMin && dist < bestDist) {
      bestDist = dist;
      bestIndex = colour.index;
    }
    if (passes45 && dist < best45Dist) {
      best45Dist = dist;
      best45Index = colour.index;
    }
  }
  if (bestIndex !== -1) return `ansi256(${bestIndex})`;
  if (best45Index !== -1) return `ansi256(${best45Index})`;
  return hex;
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
    {
      readonly accent: string;
      readonly highlight: string;
      readonly success: string;
      readonly warn: string;
      readonly danger: string;
    }
  >
> = {
  // green is unreadable on the white of most schemes: there a success keeps the accent, its sign says the rest
  // of the bright hues only violet and red are words everywhere: Solarized draws its bright green, blue and yellow as greys
  dark: { accent: "cyan", highlight: "magentaBright", success: "green", warn: "yellow", danger: "redBright" },
  light: { accent: "blue", highlight: "blue", success: "blue", warn: "magenta", danger: "red" },
  unknown: { accent: "bold", highlight: "bold", success: "bold", warn: "bold", danger: "bold" },
};

function sixteenColour(token: string, hues: (typeof SIXTEEN)["dark"]): string {
  switch (token) {
    case "warn":
    case "ctxWarn":
    case "codeNumber":
    case "codeType":
      return hues.warn;
    case "danger":
    case "ctxBad":
      return hues.danger;
    case "success":
    case "ctxGood":
    case "activeBadge":
    case "codeString":
      return hues.success;
    case "highlight":
    case "codeKeyword":
      return hues.highlight;
    case "accent":
    case "accentBright":
    case "signature":
    case "code":
    case "codeCall":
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
  if (depth === "ansi16" || terminal.background === undefined || terminal.background !== own)
    for (const token of BAND_TOKENS) delete next[token];
  // The default look is drawn on a ground of its own. On that of the terminal its surfaces are the same steps.
  if (own !== undefined && half === own && depth !== "ansi16" && palette.panel === TOKENS.surface[own] && !Object.hasOwn(palette, "id")) {
    const page = terminal.isLooks === true ? undefined : (terminal.colour?.toLowerCase() ?? USUAL_PAGE[own]);
    delete next.ground;
    const on = surfacesOn(page, own, depth);
    next.panel = on.surface;
    next.raised = on.surface;
    if (next.messageBand !== undefined) next.messageBand = on.mark;
    if (next.diffAdded !== undefined) next.diffAdded = on.added;
    if (next.diffRemoved !== undefined) next.diffRemoved = on.removed;
    if (page === undefined) {
      next.ground = lookGround(own, depth);
      // The words of the page are the look's, too: nothing of the terminal's own is behind them.
      next.text = TOKENS.text[own];
      for (const name of ["brand", "userPrefix"]) if (next[name] === "") next[name] = TOKENS.bright[own];
    }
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
    if (depth === "ansi256" && own !== undefined)
      for (const token of BAND_TOKENS)
        if (colourOf(token) !== undefined)
          next[token] = chosenFixedColour(String(palette[token])) ?? `ansi256(${FIXED_BANDS[own][token]})`;
    // The usual grounds count beside a measured one: a theme looks the same in every start, whether the terminal was asked or not.
    const around =
      half === undefined
        ? UNKNOWN_GROUNDS
        : terminal.isLooks === true
          ? [String(next.ground)]
          : [...USUAL_GROUNDS[half], ...(terminal.colour === undefined ? [] : [terminal.colour])];
    const panel = shownHex(typeof next.panel === "string" ? next.panel : "");
    const everywhere = panel === undefined ? around : [panel, ...around];
    for (const token of words) {
      const role = TOKEN_ROLES[token]!;
      const band = shownHex(String(next[ALSO_ON[token] ?? ""] ?? ""));
      const grounds = band === undefined ? everywhere : [band, ...everywhere];
      // No grey reads on black, on white and on the dark greys between them: where nothing is known, greys are the terminal's own text colour.
      if (half === undefined && (role === "text" || role === "secondary" || role === "hint")) {
        next[token] = "";
        continue;
      }
      // the hints first: secondary text keeps a step above them, whatever they came to, where the palette has one
      const hint = TOKEN_ROLES[token] === "secondary" && palette.muted !== palette.dim ? shownHex(String(next.dim)) : undefined;
      // On its own ground the look says itself how far each word steps back; a colour of a skin has to read there, too.
      const least = MINIMUM_CONTRAST[terminal.isLooks === true && role !== "frame" ? "word" : role];
      const minimum = Math.max(
        least,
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
