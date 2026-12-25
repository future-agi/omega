import { afterEach, describe, expect, it } from "vitest";
import { resolveStatusBarSurface } from "./components/StatusBar.js";
import { fixedColourHex, readableColour, shownHex, type ColourDepth } from "./readable-palette.js";
import { applySkin, TUI_SKINS } from "./skin.js";
import {
  defaultTuiTheme,
  plainTuiTheme,
  resolveTuiTheme,
  setAutoThemeBackground,
  setTuiColourDepth,
  TUI_THEME_NAMES,
  type TuiTheme,
} from "./theme.js";
import { asDesignerThemeTokens } from "./themes.js";

/**
 * Every word and every frame the chat draws can be read, in every theme and skin, on every background. The limits stand
 * here as numbers, and the contrast is computed here again (WCAG 2.2, 1.4.3 and 1.4.11), so that a change to the module
 * under test cannot move them along.
 */
const WORDS = 4.5;
const FRAMES = 3;

function contrast(one: string, other: string): number {
  const luminance = (hex: string): number =>
    [1, 3, 5].reduce((sum, at, i) => {
      const c = parseInt(hex.slice(at, at + 2), 16) / 255;
      return (
        sum +
        [0.2126, 0.7152, 0.0722][i]! * (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      );
    }, 0);
  const [a, b] = [luminance(one), luminance(other)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

afterEach(() => {
  setAutoThemeBackground(undefined);
  setTuiColourDepth("truecolor");
});

interface Terminal {
  readonly name: string;
  readonly background?: "light" | "dark";
  readonly colour?: string;
  /** The backgrounds this terminal may really have. */
  readonly really: readonly string[];
}
const DARK = ["#000000", "#1e1e1e", "#282c34"];
const LIGHT = ["#ffffff", "#fdf6e3"];
const measured = (background: "light" | "dark", colours: readonly string[]): Terminal[] =>
  colours.map((colour) => ({ name: `measured ${colour}`, background, colour, really: [colour] }));
const TERMINALS: readonly Terminal[] = [
  { name: "known to be dark", background: "dark", really: DARK },
  { name: "known to be light", background: "light", really: LIGHT },
  // Black, VS Code, One Dark, Nord, Solarized Dark; white, Solarized Light, Gruvbox Light, a grey window.
  ...measured("dark", [...DARK, "#2e3440", "#002b36", "#3b4252"]),
  ...measured("light", [...LIGHT, "#fbf1c7", "#e8e8e8"]),
  { name: "unknown", really: [] },
];
const DEPTHS: readonly ColourDepth[] = ["truecolor", "ansi256"];
const COLOURED = TUI_THEME_NAMES.filter((name) => name !== "plain");

/** What each palette token is drawn as. `glow`, `border` and `modalBorder` are frames, rules and table lines. */
const WORD_TOKENS = [
  "text",
  "brand",
  "userPrefix",
  "muted",
  "dim",
  "accent",
  "accentBright",
  "highlight",
  "success",
  "warn",
  "danger",
  "ctxGood",
  "ctxWarn",
  "ctxBad",
] as const;
const FRAME_TOKENS = ["border", "glow"] as const;

/**
 * Each pair drawn with `theme`: [what, colour, ground, least contrast]. A word stands on the terminal's background and on
 * the panel. A selected row and the cursor are the same two colours the other way round (`inverse`), which is the same
 * contrast. An empty value is the terminal's own text colour and a name (`bold`) is no colour.
 */
function pairs(
  theme: TuiTheme,
  really: readonly string[],
): readonly (readonly [string, string, string, number])[] {
  const out: (readonly [string, string, string, number])[] = [];
  const add = (
    what: string,
    colour: string | undefined,
    ground: string | undefined,
    least: number,
  ): void => {
    const [shown, under] = [shownHex(colour ?? ""), shownHex(ground ?? "")];
    if (shown !== undefined && under !== undefined)
      out.push([`${what} ${shown} on ${under}`, shown, under, least]);
  };
  for (const ground of [...really, theme.panel]) {
    for (const token of WORD_TOKENS) add(token, theme[token], ground, WORDS);
    for (const token of FRAME_TOKENS) add(token, theme[token], ground, FRAMES);
  }
  // The sign-in, plan and migration cards and the model list draw these, on a fill of their own.
  const card = asDesignerThemeTokens(theme);
  for (const ground of [...really, card.modalBg]) {
    for (const token of [
      "activeBadge",
      "accentBright",
      "success",
      "warn",
      "highlight",
      "text",
      "muted",
      "dim",
    ] as const)
      add(`card ${token}`, card[token], ground, WORDS);
    for (const token of ["modalBorder", "border"] as const)
      add(`card ${token}`, card[token], ground, FRAMES);
  }
  // The status bar has a fill of its own in the light designer themes.
  const bar = resolveStatusBarSurface(theme);
  for (const ground of bar.backgroundColor ? [bar.backgroundColor] : really) {
    add("status bar", bar.footerTextColor, ground, WORDS);
    for (const token of [
      "warn",
      "danger",
      "accent",
      "muted",
      "dim",
      "ctxGood",
      "ctxWarn",
      "ctxBad",
    ] as const)
      add(`status bar ${token}`, theme[token], ground, WORDS);
  }
  return out;
}

/** Nothing measured: a theme somebody chose is drawn for its own half, `auto` for black and white. */
const reallyUnder = (terminal: Terminal, name: string): readonly string[] =>
  terminal.background !== undefined
    ? terminal.really
    : name === "auto"
      ? ["#000000", "#ffffff"]
      : name.includes("light")
        ? LIGHT
        : DARK;

const tooFaint = (theme: TuiTheme, really: readonly string[]): string[] =>
  pairs(theme, really)
    .filter(([, colour, ground, least]) => contrast(colour, ground) < least)
    .map(
      ([what, colour, ground, least]) =>
        `${what}: ${contrast(colour, ground).toFixed(2)}, wanted ${least}`,
    );

describe("every word and frame reads, in every theme", () => {
  for (const depth of DEPTHS) {
    for (const terminal of TERMINALS) {
      it(`${depth}, background ${terminal.name}`, () => {
        setAutoThemeBackground(terminal.background, terminal.colour);
        setTuiColourDepth(depth);
        let checked = 0;
        for (const name of COLOURED) {
          const theme = resolveTuiTheme(name);
          const really = reallyUnder(terminal, name);
          expect(tooFaint(theme, really), name).toEqual([]);
          checked += pairs(theme, really).length;
          for (const skin of TUI_SKINS)
            expect(
              tooFaint(applySkin(theme, skin), really),
              `${name} with the ${skin.name} skin`,
            ).toEqual([]);
        }
        expect(checked).toBeGreaterThan(COLOURED.length * 20);
      });
    }
  }

  it("fails on the palette as it was: the measuring itself finds a grey nobody can read", () => {
    const found = tooFaint(defaultTuiTheme, DARK).join("\n");
    expect(found).toContain("dim #6e6e6e on #000000: 4.1");
    expect(found).toContain("border #2e2e2e on #282c34: 1.0");
  });
});

describe("the order of weight is still seen: text, then secondary, then hints", () => {
  it.each(
    TERMINALS.filter((terminal) => terminal.background !== undefined).map(
      (terminal) => [terminal.name, terminal] as const,
    ),
  )("background %s", (_name, terminal) => {
    setAutoThemeBackground(terminal.background, terminal.colour);
    for (const name of COLOURED) {
      const theme = resolveTuiTheme(name);
      for (const ground of terminal.really) {
        const [secondary, hint] = [contrast(theme.muted, ground), contrast(theme.dim, ground)];
        expect(secondary / hint, `${name}: secondary text over hints on ${ground}`).toBeGreaterThan(
          1.12,
        );
        if (theme.text !== "")
          expect(
            contrast(theme.text, ground),
            `${name}: text over secondary on ${ground}`,
          ).toBeGreaterThan(secondary);
      }
    }
    // The palettes without a text colour use the terminal's own; iTerm2's is #bbbbbb on black.
    if (terminal.colour === "#000000")
      expect(contrast("#bbbbbb", "#000000")).toBeGreaterThan(
        contrast(resolveTuiTheme("dark").muted, "#000000"),
      );
  });
});

describe("a terminal that does not say which background it has", () => {
  it.each(["truecolor", "ansi256"] as const)(
    "%s: text, secondary text and hints are the terminal's own text colour, and the hues stay, a skin's too",
    (depth) => {
      setTuiColourDepth(depth);
      const auto = resolveTuiTheme("auto");
      expect([auto.text, auto.muted, auto.dim]).toEqual(["", "", ""]);
      for (const name of ["neon", "paper"]) {
        const theme = applySkin(auto, TUI_SKINS.find((skin) => skin.name === name)!);
        expect([theme.text, theme.muted, theme.dim], name).toEqual(["", "", ""]);
        for (const token of [
          "brand",
          "userPrefix",
          "accent",
          "success",
          "warn",
          "danger",
        ] as const) {
          const hue = shownHex(theme[token]);
          expect(hue, `${name}.${token} is a colour`).toBeDefined();
          for (const ground of ["#000000", "#ffffff"])
            expect(contrast(hue!, ground), `${name}.${token} on ${ground}`).toBeGreaterThanOrEqual(
              WORDS,
            );
        }
      }
    },
  );
});

describe("a colour is changed as little as it must be", () => {
  it("keeps what already reads, and moves the rest only in lightness", () => {
    expect(readableColour("#4d9dff", ["#000000", "#171717"], 4.5)).toBe("#4d9dff");
    const grey = readableColour("#6e6e6e", ["#000000", "#171717"], 4.5);
    expect(grey).toMatch(/^#(..)\1\1$/); // still a grey
    expect(contrast(grey, "#171717")).toBeLessThan(4.6);
    const blue = readableColour("#565f89", ["#24283b"], 4.5);
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(blue.slice(at, at + 2), 16)) as [
      number,
      number,
      number,
    ];
    expect((g - r) / (b - r)).toBeCloseTo((0x5f - 0x56) / (0x89 - 0x56), 1); // the same hue
  });

  it("the default dark theme: the greys and frames are lifted, the red by a shade, everything else is as designed, asked or not", () => {
    const drawn = {
      ...defaultTuiTheme,
      muted: "#a7a7a7",
      dim: "#939393",
      border: "#757575",
      danger: "#e66e65",
      ctxBad: "#e66e65",
    };
    expect(resolveTuiTheme("dark")).toEqual(drawn);
    for (const colour of [undefined, "#000000", "#1e1e1e", "#282c34"]) {
      setAutoThemeBackground("dark", colour);
      expect(resolveTuiTheme("dark"), colour).toEqual(drawn);
    }
    setAutoThemeBackground("dark", "#3b4252"); // a lighter window than the usual ones needs a lighter hint
    expect(contrast(resolveTuiTheme("dark").dim, "#3b4252")).toBeGreaterThanOrEqual(4.5);
  });

  it("returns the same object for the same terminal, and another one after the terminal changed", () => {
    const first = resolveTuiTheme("tokyo-night");
    expect(resolveTuiTheme("tokyo-night")).toBe(first);
    setTuiColourDepth("ansi256");
    expect(resolveTuiTheme("tokyo-night")).not.toBe(first);
  });
});

describe("a terminal without 24-bit colour", () => {
  /** What the sixteen colours are in terminals as they come: [black background, or white], number → colour. */
  const SCHEMES: Readonly<
    Record<string, { readonly ground: string; readonly colours: Readonly<Record<string, string>> }>
  > = {
    "xterm on black": {
      ground: "#000000",
      colours: { cyan: "#00cdcd", yellow: "#cdcd00", redBright: "#ff0000" },
    },
    "the Linux console": {
      ground: "#000000",
      colours: { cyan: "#00aaaa", yellow: "#aa5500", redBright: "#ff5555" },
    },
    "iTerm2 on black": {
      ground: "#000000",
      colours: { cyan: "#00c5c7", yellow: "#c7c400", redBright: "#ff6d67" },
    },
    "Solarized Dark": {
      ground: "#002b36",
      colours: { cyan: "#2aa198", yellow: "#b58900", redBright: "#cb4b16" },
    },
    "xterm on white": {
      ground: "#ffffff",
      colours: { blue: "#0000ee", magenta: "#cd00cd", red: "#cd0000" },
    },
    "Tango on white": {
      ground: "#ffffff",
      colours: { blue: "#3465a4", magenta: "#75507b", red: "#cc0000" },
    },
  };

  it.each(Object.entries(SCHEMES))(
    "16 colours, %s: no grey turns into black, and the hues read",
    (_name, scheme) => {
      setAutoThemeBackground(scheme.ground === "#ffffff" ? "light" : "dark");
      setTuiColourDepth("ansi16");
      for (const name of COLOURED) {
        const theme = resolveTuiTheme(name) as unknown as Record<string, unknown>;
        for (const token of [...WORD_TOKENS, ...FRAME_TOKENS]) {
          const colour = String(theme[token]);
          if (["text", "muted", "dim", "border"].includes(token))
            expect(colour, `${name}.${token} is the terminal's own text colour`).toBe("");
          if (colour === "") continue;
          expect(Object.keys(scheme.colours), `${name}.${token}`).toContain(colour);
          expect(
            contrast(scheme.colours[colour]!, scheme.ground),
            `${name}.${token} ${colour}`,
          ).toBeGreaterThanOrEqual(3);
        }
        expect(theme.panel, "no fill: its shade would be the terminal's guess").toBeUndefined();
        expect(asDesignerThemeTokens(theme as unknown as TuiTheme).modalBg).toBe("");
      }
    },
  );

  it("16 colours on an unknown background: weight, no hue", () => {
    setTuiColourDepth("ansi16");
    const { muted, dim, accent, warn } = resolveTuiTheme("auto");
    expect([muted, dim, accent, warn]).toEqual(["", "", "bold", "bold"]);
  });

  it("256 colours: each value names one of the fixed colours, never one of the sixteen a scheme may redraw", () => {
    setTuiColourDepth("ansi256");
    for (const name of COLOURED) {
      const theme = resolveTuiTheme(name);
      for (const token of [...WORD_TOKENS, ...FRAME_TOKENS, "panel"] as const) {
        const colour = theme[token] ?? "";
        if (colour !== "")
          expect(
            Number(/^ansi256\((\d+)\)$/.exec(colour)?.[1]),
            `${name}.${token} = ${colour}`,
          ).toBeGreaterThanOrEqual(16);
      }
    }
    expect([fixedColourHex(16), fixedColourHex(231), fixedColourHex(243)]).toEqual([
      "#000000",
      "#ffffff",
      "#767676",
    ]);
  });
});

describe("no colour at all (NO_COLOR, /theme plain, /access on)", () => {
  it("no word is faint: hints and secondary text say something", () => {
    for (const token of WORD_TOKENS)
      expect(["", "bold"], `plain.${token}`).toContain(plainTuiTheme[token]);
    expect(resolveTuiTheme("plain")).toBe(plainTuiTheme);
  });
});
