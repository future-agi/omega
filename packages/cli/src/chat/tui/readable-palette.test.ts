import { afterEach, describe, expect, it } from "vitest";
import { contrastRatio, fixedColourHex, readableColour, shownHex, surfacesOn, type ColourDepth } from "./readable-palette.js";
import { applySkin, TUI_SKINS } from "./skin.js";
import {
  defaultTuiTheme,
  plainTuiTheme,
  resolveTuiTheme,
  rolesOf,
  setAutoThemeBackground,
  setTuiColourDepth,
  TUI_THEME_NAMES,
  type TuiTheme,
} from "./theme.js";
import { asDesignerThemeTokens } from "./themes.js";
import { SHADES } from "./theme-tokens.js";

/**
 * Every word and every frame the chat draws can be read, in every theme and skin, on every background. The limits stand
 * here as numbers, and the contrast is computed here again (WCAG 2.2, 1.4.3 and 1.4.11), so that a change to the module
 * under test cannot move them along.
 */
const WORDS = 4.5;
const FRAMES = 2;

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
  for (const ground of really) {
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
    : name === "auto" || name === "terminal"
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
    const found = tooFaint({ ...defaultTuiTheme, dim: "#7f849c", border: "#4a4f6a" }, DARK).join("\n");
    expect(found).toContain("dim #7f849c on #282c34: 3.7");
    expect(found).toContain("border #4a4f6a on #282c34: 1.7");
  });
});

const LOOK = new Set(["auto", "terminal", "color", "dark", "light"]);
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
        // The default look has one grey for both; the keys in a hint are brighter there.
        if (!LOOK.has(name))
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
    // The palettes without a text colour use the terminal's own; the one of VS Code is #cccccc.
    if (terminal.colour === "#000000")
      expect(contrast("#cccccc", "#000000")).toBeGreaterThan(
        contrast(resolveTuiTheme("dark").muted, "#000000"),
      );
  });
});

describe("the bands: the person's message, the added and the removed lines", () => {
  const BANDS = ["messageBand", "diffAdded", "diffRemoved"] as const;

  it.each(DEPTHS)("%s: what stands on them reads, and the three are told apart", (depth) => {
    setTuiColourDepth(depth);
    for (const [background, name, ownText] of [
      ["dark", "dark", "#ffffff"],
      ["light", "light", "#000000"],
    ] as const) {
      setAutoThemeBackground(background);
      const theme = resolveTuiTheme(name);
      const [message, added, removed] = BANDS.map((band) => shownHex(theme[band] ?? "")!);
      // Among the fixed colours there is no quiet green and red: the sign and the number of a line say it, and its new words are bold.
      expect(new Set([message, added, removed]).size, name).toBe(depth === "truecolor" ? 3 : 2);
      for (const [colour, band] of [
        [theme.accent, message],
        [theme.success, added],
        [theme.danger, removed],
      ] as const)
        expect(contrast(shownHex(colour)!, band!), `${name}: ${colour} on ${band}`).toBeGreaterThanOrEqual(WORDS);
      for (const band of [message, added, removed])
        expect(contrast(ownText, band!), `${name}: the terminal's text on ${band}`).toBeGreaterThanOrEqual(7);
    }
  });

  it("are left out on the other half, on an unknown background and with sixteen colours", () => {
    const bandsOf = (name: string) => BANDS.map((band) => resolveTuiTheme(name)[band]);
    const none = [undefined, undefined, undefined];
    setAutoThemeBackground("light");
    expect(bandsOf("dark")).toEqual(none);
    setAutoThemeBackground("dark");
    expect(bandsOf("light")).toEqual(none);
    setTuiColourDepth("ansi16");
    expect(bandsOf("dark")).toEqual(none);
    setTuiColourDepth("truecolor");
    setAutoThemeBackground(undefined);
    for (const name of ["auto", "dark", "light", "plain"]) expect(bandsOf(name), name).toEqual(none);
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

  it("the default dark theme: everything is as designed, asked or not; on another background only the surfaces follow it", () => {
    setAutoThemeBackground("dark", "#1e1e1e");
    const drawn = resolveTuiTheme("dark");
    setAutoThemeBackground(undefined);
    const { messageBand: _band, diffAdded: _added, diffRemoved: _removed, ...withoutBands } = drawn;
    expect(resolveTuiTheme("dark"), "nothing known: no band under the terminal's own text colour").toEqual(withoutBands);
    for (const colour of [undefined, "#1e1e1e"]) {
      setAutoThemeBackground("dark", colour);
      expect(resolveTuiTheme("dark"), colour).toEqual(drawn);
    }
    for (const colour of ["#000000", "#282c34", "#002b36"]) {
      setAutoThemeBackground("dark", colour);
      const { panel, raised, messageBand, diffAdded: _new, diffRemoved: _gone, ...words } = resolveTuiTheme("dark");
      const { panel: _panel, raised: _raised, messageBand: _marked, diffAdded: _newHere, diffRemoved: _goneHere, ...asDesigned } = drawn;
      if (colour === "#000000") expect(words, colour).toEqual(asDesigned); // a lighter one lifts the surfaces, and some words with them
      expect(contrast(panel!, colour), `the surface stands off ${colour}`).toBeGreaterThanOrEqual(SHADES.surface.off.dark);
      expect(raised, "the head of a card is on the same surface").toBe(panel);
      expect(contrast(messageBand!, panel!), "and a marked row stands off it").toBeGreaterThan(1.2);
    }
    setAutoThemeBackground("dark", "#002b36"); // a surface keeps the colour of its window: here the blue-green of Solarized
    const [red, green, blue] = [1, 3, 5].map((at) => Number.parseInt(resolveTuiTheme("dark").panel!.slice(at, at + 2), 16));
    expect(red! + 20 < green! && green! < blue!, resolveTuiTheme("dark").panel).toBe(true);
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
      colours: { cyan: "#00cdcd", green: "#00cd00", yellow: "#cdcd00", redBright: "#ff0000", magentaBright: "#ff00ff" },
    },
    "the Linux console": {
      ground: "#000000",
      colours: { cyan: "#00aaaa", green: "#00aa00", yellow: "#aa5500", redBright: "#ff5555", magentaBright: "#ff55ff" },
    },
    "iTerm2 on black": {
      ground: "#000000",
      colours: { cyan: "#00c5c7", green: "#00c200", yellow: "#c7c400", redBright: "#ff6d67", magentaBright: "#ff76ff" },
    },
    "Solarized Dark": {
      ground: "#002b36",
      colours: { cyan: "#2aa198", green: "#859900", yellow: "#b58900", redBright: "#cb4b16", magentaBright: "#6c71c4" },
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

describe("the surfaces on a light page with a colour of paper", () => {
  it("are the page itself, all three colours darker by the same factor", () => {
    expect(surfacesOn("#fbf1c7", "light")).toMatchObject({ surface: "#f2e8c0", message: "#ece2bb", box: "#e6ddb7" });
    const channels = (hex: string): number[] => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
    for (const page of ["#fdf6e3", "#fbf1c7", "#f5f0dc"])
      for (const kind of ["surface", "message", "box", "mark"] as const) {
        const factors = channels(surfacesOn(page, "light")[kind]).map((channel, at) => channel / channels(page)[at]!);
        expect(Math.max(...factors) - Math.min(...factors), `${kind} on ${page}`).toBeLessThan(0.01);
      }
  });

  it("no other page is taken for paper: a grey, a bluish or a dark one keeps its own steps", () => {
    for (const [page, half] of [["#ffffff", "light"], ["#fafafa", "light"], ["#eff1f5", "light"], ["#282828", "dark"], ["#002b36", "dark"]] as const) {
      const { surface } = surfacesOn(page, half);
      expect(contrastRatio(surface, page), page).toBeLessThan(1.15);
      expect(contrastRatio(surface, page), page).toBeGreaterThan(1.05);
    }
  });
});

describe("what waits for the person, with 256 colours on white", () => {
  it("is a brown that is no green, and on the marked row, where it would be too faint, the ink of that row", () => {
    setTuiColourDepth("ansi256");
    setAutoThemeBackground("light", "#ffffff");
    const { waits, plate, plateInk, plateWaits } = rolesOf(resolveTuiTheme("auto"));
    expect(waits).toBe("ansi256(94)");
    expect(contrastRatio(shownHex(waits)!, shownHex(plate!)!)).toBeLessThan(4.5);
    expect(plateWaits).toBe(plateInk);
    setTuiColourDepth("truecolor");
    const own = rolesOf(resolveTuiTheme("auto"));
    expect(own.plateWaits).not.toBe(own.plateInk);
  });
});

describe("no colour at all (NO_COLOR, /theme plain, /access on)", () => {
  it("no word is faint: hints and secondary text say something", () => {
    for (const token of WORD_TOKENS)
      expect(["", "bold"], `plain.${token}`).toContain(plainTuiTheme[token]);
    expect(resolveTuiTheme("plain")).toBe(plainTuiTheme);
  });
});

describe("First Light x Cutlight signature palette and 16-color completeness", () => {
  it("future-agi uses neutral Cutlight surfaces with zero navy bleed and bright white user prefix", () => {
    setAutoThemeBackground("dark", "#000000");
    setTuiColourDepth("truecolor");
    const theme = resolveTuiTheme("future-agi");
    const roles = rolesOf(theme);
    expect(roles.surface).toBe("#1a1c22");
    expect(roles.youBand).toBe("#1f2129");
    expect(roles.box).toBe("#24262f");
    expect(roles.plate).toBe("#313546");
    expect(roles.accent).toBe("#a4b4ff");
    expect(roles.you).toBe("#f6f7fb");
    expect(roles.added).toBe("#182920");
    expect(roles.removed).toBe("#321f23");
  });

  it("ansi16 leaves no raw 24-bit hex on any theme or role token (including signature and code tokens)", () => {
    setTuiColourDepth("ansi16");
    for (const bg of ["dark", "light", undefined] as const) {
      setAutoThemeBackground(bg);
      for (const name of COLOURED) {
        const resolved = resolveTuiTheme(name) as unknown as Record<string, unknown>;
        for (const [key, value] of Object.entries(resolved)) {
          if (["canvas", "surface", "fg", "badgeBg", "badgeFg", "diffAdd", "diffRemove", "diffHunk", "codeBg", "codeFg", "codeComment", "modalBg", "swatches", "id", "label", "description", "appearance", "isDefault"].includes(key)) continue;
          if (typeof value === "string") expect(value, `${name}.${key} in ansi16 (${bg})`).not.toMatch(/^#[0-9a-f]{6}$/iu);
        }
        const roles = rolesOf(resolveTuiTheme(name)) as unknown as Record<string, unknown>;
        for (const [key, value] of Object.entries(roles)) {
          if (typeof value === "string") expect(value, `${name}.roles.${key} in ansi16 (${bg})`).not.toMatch(/^#[0-9a-f]{6}$/iu);
        }
      }
    }
  });
});

describe("non-default theme resolution stays fast across ansi256 and truecolor", () => {
  it("resolves persisted designer and built-in themes under unknown and measured grounds without stalling", () => {
    const nonDefault = [
      "tokyo-night",
      "catppuccin-mocha",
      "nord-frost",
      "midnight-obsidian",
      "solarized-light",
      "paper-light",
      "future-agi",
      "nebula",
      "matrix",
      "ice",
      "forge",
    ] as const;
    const t0 = performance.now();
    for (const depth of ["ansi256", "truecolor"] as const) {
      setTuiColourDepth(depth);
      for (const name of nonDefault) {
        setAutoThemeBackground(undefined);
        const beforeOsc = resolveTuiTheme(name);
        const rolesBefore = rolesOf(beforeOsc);
        expect(rolesBefore.text).toBeTruthy();

        setAutoThemeBackground(name.includes("light") ? "light" : "dark", name.includes("light") ? "#ffffff" : "#1e1e1e", false);
        const afterOsc = resolveTuiTheme(name);
        const rolesAfter = rolesOf(afterOsc);
        expect(rolesAfter.accent).toBeTruthy();
        if (depth === "ansi256") {
          expect(afterOsc.panel).toMatch(/^ansi256\(\d+\)$/u);
        }
      }
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
  });
});
