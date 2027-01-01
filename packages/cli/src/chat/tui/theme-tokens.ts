/**
 * The colours of the default look, "Ink", once and for all places: each with its one job, for a dark and a light terminal, and
 * for a terminal that has only the 256 fixed colours. theme.ts makes palettes and roles of them; a component asks for a role
 * (`rolesOf`) and never for a value from here.
 */
export type Half = "dark" | "light";
type Token = Readonly<Record<Half | "dark256" | "light256", string>>;

const token = (dark: string, light: string, dark256: number, light256: number): Token => ({
  dark,
  light,
  dark256: `ansi256(${dark256})`,
  light256: `ansi256(${light256})`,
});

export const TOKENS = {
  /** The ground of the whole window in the full-screen chat (own-ground.ts). Every surface is a small step above it. */
  page: token("#111217", "#fbfbfd", 233, 231),
  // what words stand on
  /** Code, output, a card, an open question or list. */
  surface: token("#1a1c22", "#f1f2f6", 234, 255),
  /** The head of a card: the same surface, only its words are bold. */
  raised: token("#1a1c22", "#f1f2f6", 234, 255),
  /** What the person said; `landing` in its first moment, and the row of it that stays at the top. */
  message: token("#1f2129", "#eaecf2", 235, 255),
  landing: token("#24262f", "#e4e6ef", 236, 254),
  /** The message box, where one writes. */
  box: token("#24262f", "#e4e6ef", 236, 254),
  /** The marked row: the one place where the keys are. */
  mark: token("#313546", "#d6d9ec", 237, 189),
  added: token("#182920", "#def1e6", 234, 255),
  addedWords: token("#224232", "#c3e6d2", 238, 194),
  removed: token("#321f23", "#f8e8eb", 234, 255),
  removedWords: token("#582d38", "#f4d4da", 238, 224),
  // words: three steps of grey carry nearly everything
  text: token("#d2d5de", "#2b2e38", 252, 237),
  /** What the person said, headings, names, what runs now. */
  bright: token("#f6f7fb", "#12141b", 231, 233),
  /** The second thing: results, keys, the row that ends a job. */
  soft: token("#a3a8b8", "#575a66", 248, 240),
  dim: token("#a3a8b8", "#575a66", 248, 240),
  /** A heading of an answer: nearly white, its weight says it. */
  ice: token("#eceff8", "#1a1e2b", 255, 234),
  /** The one accent, out of the star: Omega's name and star, the sign of the marked row, the cursor. Nothing else. */
  accent: token("#a4b4ff", "#434eb8", 147, 25),
  /** The star flows from this one through the accent to violet and back. */
  star: token("#b4e1ff", "#1d6d96", 153, 24),
  /** What a click opens: a file, a folder, an address; and whatever can be chosen. */
  blue: token("#b8c5e2", "#2f5291", 153, 24),
  violet: token("#c3b2f0", "#6a4aa8", 183, 55),
  // three words of meaning, always small
  green: token("#8fc9a3", "#286742", 114, 22),
  red: token("#e79a9c", "#a5373f", 210, 124),
  amber: token("#e8bd80", "#7f4d0e", 180, 94),
  /** The name of the person. */
  mine: token("#f6f7fb", "#12141b", 231, 233),
  /** First and second words on the marked row. */
  ink: token("#f6f7fb", "#12141b", 231, 233),
  ink2: token("#d2d5de", "#2b2e38", 252, 237),
  // code: high-contrast syntax tokens across TrueColor + 256-color (keyword, call, string, number, type, punctuation)
  keyword: token("#c6a0f6", "#752fec", 183, 55),
  call: token("#82aaff", "#1d4ed8", 111, 25),
  quoted: token("#a6e3a1", "#126f35", 151, 22),
  number: token("#fab387", "#9d4808", 216, 94),
  type: token("#f9e2af", "#0369a1", 223, 24),
  thinkingCode: token("#a0a5bb", "#575a66", 248, 240),
  punctuation: token("#a0a5bb", "#575a66", 248, 240),
  /** Subtle borders and the empty part of a bar; never body words. */
  rest: token("#626a80", "#a0a6b8", 242, 248),
} as const satisfies Readonly<Record<string, Token>>;

/** The background of a terminal that has not said its own, for working out the surfaces. */
export const USUAL_PAGE: Readonly<Record<Half, string>> = { dark: "#1e1e1e", light: "#ffffff" };

/** A shade of the background: how far it stands off, as a contrast, and its hue and strength where it is not the background's own. */
export interface Shade {
  readonly off: Readonly<Record<Half, number>>;
  readonly hue?: number;
  readonly strength?: Readonly<Record<Half, number>>;
}
/** A breath of the star's blue, for a window that is a plain grey. */
export const OWN_HUE = { hue: 230, strength: { dark: 0.08, light: 0.22 } } as const;
/** The hues of paper, from orange to yellow. A light page of such a colour is only made darker: a step of its own hue looks green or pink there. */
export const PAPER = { from: 20, to: 65, strengthFrom: 0.15 } as const;
const GREEN = 150;
const RED = 345;
const [LINE, WORDS] = [
  { dark: 0.25, light: 0.5 },
  { dark: 0.32, light: 0.5 },
] as const;
/** The same small steps on the terminal's own background, where the window has not the ground of the look. */
export const SHADES = {
  surface: { off: { dark: 1.11, light: 1.08 } },
  message: { off: { dark: 1.18, light: 1.14 } },
  box: { off: { dark: 1.24, light: 1.2 } },
  landing: { off: { dark: 1.24, light: 1.2 } },
  mark: { off: { dark: 1.53, light: 1.35 } },
  /** Off the surface that they lie on. */
  added: { off: { dark: 1.1, light: 1.06 }, hue: GREEN, strength: LINE },
  removed: { off: { dark: 1.1, light: 1.06 }, hue: RED, strength: LINE },
  /** Off the line that they stand in. */
  addedWords: { off: { dark: 1.36, light: 1.15 }, hue: GREEN, strength: WORDS },
  removedWords: { off: { dark: 1.36, light: 1.15 }, hue: RED, strength: WORDS },
} as const satisfies Readonly<Record<string, Shade>>;

/** Where two of the table have the same colour, the first one says its fixed one. */
const fixed: ReadonlyMap<string, string> = new Map(
  Object.values(TOKENS)
    .flatMap((one) => [[one.dark, one.dark256] as const, [one.light, one.light256] as const])
    .reverse(),
);

/** The fixed colour that was chosen by eye for a colour of the table; the nearest one is often another colour. */
export const chosenFixedColour = (hex: string): string | undefined => fixed.get(hex);
