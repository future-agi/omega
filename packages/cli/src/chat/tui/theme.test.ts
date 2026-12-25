import { afterEach, describe, expect, it } from "vitest";
import { readableOnThisTerminal as drawn, resolveTuiTheme, defaultTuiTheme, lightTuiTheme, plainTuiTheme, nebulaTuiTheme, matrixTuiTheme, iceTuiTheme, TUI_THEME_NAMES, resolveSpinnerFrames, TUI_SPINNER_FRAMES, SPINNER_STYLE_NAMES, detectColorCapability, setAutoThemeBackground,
  forgeTuiTheme, forgeLightTuiTheme, neutralTuiTheme, TERMINAL_DEFAULT_FOREGROUND, DEFAULT_TUI_THEME_NAME, type TuiTheme
} from "./theme.js";

/** Every palette the theme names can resolve to (the base objects, panels included). */
const PALETTES: Readonly<Record<string, TuiTheme>> = {
  default: defaultTuiTheme, light: lightTuiTheme, neutral: neutralTuiTheme, plain: plainTuiTheme, forge: forgeTuiTheme,
  forgeLight: forgeLightTuiTheme, nebula: nebulaTuiTheme, matrix: matrixTuiTheme, ice: iceTuiTheme
};

/** WCAG relative luminance and contrast ratio of a #rrggbb colour against another. */
function contrast(a: string, b: string): number {
  const lum = (hex: string): number => {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
    if (m === null) throw new Error(`not a #rrggbb colour: ${hex}`);
    const [r, g, bl] = [m[1], m[2], m[3]].map((h) => {
      const c = parseInt(String(h), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe("resolveTuiTheme", () => {
  afterEach(() => setAutoThemeBackground(undefined));

  it("maps color/dark/unknown names to the default palette, and `auto` to it on a DARK terminal", () => {
    setAutoThemeBackground("dark");
    expect(resolveTuiTheme("color")).toBe(drawn(defaultTuiTheme));
    expect(resolveTuiTheme("dark")).toBe(drawn(defaultTuiTheme));
    expect(resolveTuiTheme("auto")).toBe(drawn(defaultTuiTheme));
    expect(resolveTuiTheme("nonsense")).toBe(drawn(defaultTuiTheme));
  });
  it("W2-11 — `auto` follows the detected terminal background truthfully", () => {
    setAutoThemeBackground("light");
    expect(resolveTuiTheme("auto")).toBe(drawn(lightTuiTheme));
    expect(resolveTuiTheme("AUTO")).toBe(drawn(lightTuiTheme));
    setAutoThemeBackground("dark");
    expect(resolveTuiTheme("auto")).toBe(drawn(defaultTuiTheme));
  });
  it("X02 — `auto` on an UNKNOWN background is the neutral palette: no panel fill, greys in the terminal's own text colour, hues that read on white and on black", () => {
    expect(resolveTuiTheme("auto")).toBe(drawn(neutralTuiTheme)); // nothing registered
    expect(neutralTuiTheme.panel).toBeUndefined();
    // One grey reads on white and on black, and none on the dark greys between them as well.
    for (const key of ["text", "muted", "dim"] as const) expect(resolveTuiTheme("auto")[key], key).toBe(TERMINAL_DEFAULT_FOREGROUND);
    for (const key of ["accent", "accentBright", "highlight", "success", "warn", "danger", "border", "glow", "ctxGood", "ctxWarn", "ctxBad"] as const) {
      const least = key === "border" || key === "glow" ? 3 : 4.5;
      expect(contrast(resolveTuiTheme("auto")[key], "#ffffff"), `${key} on white`).toBeGreaterThanOrEqual(least);
      expect(contrast(resolveTuiTheme("auto")[key], "#000000"), `${key} on black`).toBeGreaterThanOrEqual(least);
    }
  });
  it("X02 — body text, the brand and the user's prefix are the terminal's default foreground in EVERY palette", () => {
    expect(TERMINAL_DEFAULT_FOREGROUND).toBe("");
    for (const [name, palette] of Object.entries(PALETTES)) {
      for (const key of ["text", "brand", "userPrefix"] as const) {
        expect(palette[key], `${name}.${key}`).toBe(TERMINAL_DEFAULT_FOREGROUND);
      }
    }
  });
  it("ruling 272 — an EXPLICIT theme is drawn in full when nothing reports the background, its card fill included", () => {
    // Unknown background: no OSC 11 answer, or TERM=dumb (never asked), and no COLORFGBG, remembered
    // measurement or OMEGA_TUI_BACKGROUND. Every name but `auto` is a theme the user chose.
    setAutoThemeBackground(undefined);
    const explicit: Readonly<Record<string, TuiTheme>> = {
      color: defaultTuiTheme, dark: defaultTuiTheme, light: lightTuiTheme, forge: forgeTuiTheme,
      nebula: nebulaTuiTheme, matrix: matrixTuiTheme, ice: iceTuiTheme,
    };
    for (const [name, palette] of Object.entries(explicit)) {
      expect(resolveTuiTheme(name), `${name} on an unknown background`).toBe(drawn(palette));
      expect(resolveTuiTheme(name.toUpperCase()), `${name.toUpperCase()} on an unknown background`).toBe(drawn(palette));
    }
    expect(resolveTuiTheme("dark").panel).toBe("#171717"); // was undefined: the dark card fill was dropped
    expect(resolveTuiTheme("light").panel).toBe("#f7f7f7"); // was undefined
    expect(resolveTuiTheme("forge").panel).toBe("#1a1612"); // the dark forge, not forge-light, when nothing says light
    // Control: with nothing chosen (`auto`, the default) detection still decides: unknown is neutral, no fill.
    expect(resolveTuiTheme("auto")).toBe(drawn(neutralTuiTheme));
    expect(resolveTuiTheme(DEFAULT_TUI_THEME_NAME).panel).toBeUndefined();
    expect(resolveTuiTheme("plain")).toBe(plainTuiTheme);
  });
  it("X02 — an explicit pick's fill is left off only on the OTHER measured background; its hues stay, in a lightness that reads there", () => {
    // A fill drawn for one ground would hide the terminal's own text colour on the other one.
    setAutoThemeBackground("light");
    const { panel: _dark, ...darkRest } = defaultTuiTheme;
    expect(Object.keys(resolveTuiTheme("dark"))).toEqual(Object.keys(darkRest));
    expect(resolveTuiTheme("dark")).toBe(resolveTuiTheme("color")); // one stable object, not a new one per call
    // Dark terminal: the dark palettes paint their fill, the light one does not.
    setAutoThemeBackground("dark");
    expect(resolveTuiTheme("dark").panel).toBe("#171717");
    expect(resolveTuiTheme("nebula")).toBe(drawn(nebulaTuiTheme));
    expect(resolveTuiTheme("light").panel).toBeUndefined();
    // Light terminal: the opposite, and the hues of an explicit pick stay explicit.
    setAutoThemeBackground("light");
    expect(resolveTuiTheme("light")).toBe(drawn(lightTuiTheme));
    expect(resolveTuiTheme("dark").panel).toBeUndefined();
    expect(contrast(defaultTuiTheme.accent, "#ffffff"), "the dark blue as it is, on white").toBeLessThan(3);
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(resolveTuiTheme("dark").accent.slice(at, at + 2), 16)) as [number, number, number];
    expect(contrast(resolveTuiTheme("dark").accent, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(r < g && g < b, "still a blue").toBe(true);
    expect(resolveTuiTheme("ice").panel).toBeUndefined();
  });
  it("maps light → light and plain → plain (case-insensitive)", () => {
    setAutoThemeBackground("light");
    expect(resolveTuiTheme("light")).toBe(drawn(lightTuiTheme));
    expect(resolveTuiTheme("LIGHT")).toBe(drawn(lightTuiTheme));
    expect(resolveTuiTheme("plain")).toBe(plainTuiTheme);
  });
  it("every palette defines the signature `highlight` accent", () => {
    expect(defaultTuiTheme.highlight.length).toBeGreaterThan(0);
    expect(lightTuiTheme.highlight.length).toBeGreaterThan(0);
    expect(plainTuiTheme.highlight).toBe("bold"); // monochrome: emphasis by weight, not hue
  });

  it("no teal or ops-green — the reflex palette that makes a terminal look generic", () => {
    // This half of the old assertion is kept verbatim: it is the reason this file does not look
    // like every other agent CLI, and it survives the move to a neutral default unchanged.
    const tealOrGreen = /#2dd4bf|#0d9488|#22d3ee|#67e8f9|#4ade80|#22c55e|#059669|#34d399|#14b8a6|#10b981|#0f766e/i;
    const dumped = `${Object.values(defaultTuiTheme).join(" ")} ${Object.values(lightTuiTheme).join(" ")} ${Object.values(neutralTuiTheme).join(" ")}`;
    expect(dumped).not.toMatch(tealOrGreen);
  });

  it("the DEFAULT palettes carry no hue in their chrome — one accent, matching the console", () => {
    // THIS ASSERTION IS INVERTED FROM WHAT IT ONCE SAID. It used to REQUIRE the warm forge hexes
    // (`brand #d4a06a`, `panel #1a1612`) and was titled "warm dark/light neutrals". The console was
    // since rewritten from a tinted ramp to a neutral greyscale with a single blue accent, which
    // left the TUI as the only surface still carrying a hue — while the default theme's own comment
    // claimed it was "aligned with /app + /console". The forge palette is not gone: it is
    // `/theme forge`, asserted below.
    const isGrey = (hex: string): boolean => {
      const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
      if (m === null) return false;
      const parts = [m[1], m[2], m[3]].map((h) => parseInt(String(h ?? "0"), 16));
      return Math.max(...parts) - Math.min(...parts) <= 6;
    };
    // Chrome only. `warn`/`danger` are deliberately warm — they are STATES, and a neutral surface is
    // what lets them read; `accent` is the one colour the design allows. Text, brand and the user's
    // prefix carry no colour at all (the terminal's own foreground, asserted above).
    for (const key of ["muted", "dim", "border", "panel"] as const) {
      expect(isGrey(defaultTuiTheme[key] ?? ""), `dark ${key} = ${defaultTuiTheme[key]} carries a hue`).toBe(true);
    }
    for (const key of ["muted", "dim", "border"] as const) {
      expect(isGrey(neutralTuiTheme[key]), `neutral ${key} = ${neutralTuiTheme[key]} carries a hue`).toBe(true);
    }
    expect(defaultTuiTheme.accent).toBe("#4d9dff");
    expect(defaultTuiTheme.panel).toBe("#171717");
    // Light must not reuse the dark accent: #4d9dff fails contrast on a light ground.
    expect(lightTuiTheme.accent).toBe("#0b57d0");
    expect(lightTuiTheme.accent).not.toBe(defaultTuiTheme.accent);
  });

  it("success is never process-green on the default palettes", () => {
    expect(defaultTuiTheme.success).toBe(defaultTuiTheme.accent);
    expect(lightTuiTheme.success).toBe(lightTuiTheme.accent);
    expect(neutralTuiTheme.success).toBe(neutralTuiTheme.accent);
  });

  it("`/theme forge` still gives the copper palette, its fill on a dark terminal", () => {
    // Changing a default must not delete what it replaced.
    setAutoThemeBackground("dark");
    expect(forgeTuiTheme.highlight).toBe("#c4844a");
    expect(resolveTuiTheme("forge").highlight).toBe("#c4854c"); // the copper, a shade lighter for a #282c34 window
    expect(resolveTuiTheme("forge").glow).toBe("#d4a06a");
    expect(resolveTuiTheme("forge").panel).toBe("#1a1612");
    expect(resolveTuiTheme("FORGE")).toBe(drawn(forgeTuiTheme));
    setAutoThemeBackground("light");
    expect(resolveTuiTheme("forge")).toBe(drawn(forgeLightTuiTheme));
    expect(TUI_THEME_NAMES).toContain("forge");
  });
  it("X13 — plain carries NO colour: the terminal default, bold (SGR 1), dim (SGR 2) for frames alone, and no fill", () => {
    const allowed = new Set([TERMINAL_DEFAULT_FOREGROUND, "dim", "bold"]);
    for (const [key, value] of Object.entries(plainTuiTheme)) {
      expect(allowed.has(String(value)), `plain.${key} = ${String(value)}`).toBe(true);
    }
    expect(plainTuiTheme.panel).toBeUndefined();
    expect(plainTuiTheme.muted).toBe(TERMINAL_DEFAULT_FOREGROUND); // was dim: hints and secondary text say something
    expect(plainTuiTheme.dim).toBe(TERMINAL_DEFAULT_FOREGROUND);
    expect(plainTuiTheme.border).toBe("dim");
    expect(plainTuiTheme.accent).toBe("bold");
    expect(plainTuiTheme.danger).toBe("bold");
    expect(plainTuiTheme.warn).toBe("bold");
  });

  it("resolves the new futuristic themes nebula/matrix/ice (case-insensitive)", () => {
    setAutoThemeBackground("dark");
    expect(resolveTuiTheme("nebula")).toBe(drawn(nebulaTuiTheme));
    expect(resolveTuiTheme("MATRIX")).toBe(drawn(matrixTuiTheme));
    expect(resolveTuiTheme("ice")).toBe(drawn(iceTuiTheme));
    expect(TUI_THEME_NAMES).toEqual(expect.arrayContaining(["nebula", "matrix", "ice"]));
  });

  it("EVERY theme defines ALL TuiTheme tokens (no missing token → no blank render); only text/brand/userPrefix are the terminal default", () => {
    const tokens = Object.keys(defaultTuiTheme) as (keyof typeof defaultTuiTheme)[];
    const terminalDefault = new Set(["text", "brand", "userPrefix"]);
    for (const t of [nebulaTuiTheme, matrixTuiTheme, iceTuiTheme]) {
      for (const k of tokens) {
        const v = t[k];
        expect(typeof v).toBe("string");
        if (terminalDefault.has(k)) {
          expect(v).toBe(TERMINAL_DEFAULT_FOREGROUND);
        } else {
          expect((v ?? "").length).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe("detectColorCapability (T3)", () => {
  it("NO_COLOR (any non-empty value) → mono, overriding COLORTERM/TERM", () => {
    expect(detectColorCapability({ NO_COLOR: "1", COLORTERM: "truecolor", TERM: "xterm-256color" })).toBe("mono");
    expect(detectColorCapability({ NO_COLOR: "anything" })).toBe("mono");
  });
  it("an empty NO_COLOR is NOT set (per no-color.org) → falls through to detection", () => {
    expect(detectColorCapability({ NO_COLOR: "", COLORTERM: "truecolor" })).toBe("truecolor");
  });
  it("COLORTERM truecolor|24bit → truecolor (case-insensitive)", () => {
    expect(detectColorCapability({ COLORTERM: "truecolor" })).toBe("truecolor");
    expect(detectColorCapability({ COLORTERM: "24bit" })).toBe("truecolor");
    expect(detectColorCapability({ COLORTERM: "TrueColor" })).toBe("truecolor");
  });
  it("TERM containing 256color → ansi256", () => {
    expect(detectColorCapability({ TERM: "xterm-256color" })).toBe("ansi256");
    expect(detectColorCapability({ TERM: "screen-256color" })).toBe("ansi256");
  });
  it("otherwise → ansi16 (the safe floor)", () => {
    expect(detectColorCapability({ TERM: "xterm" })).toBe("ansi16");
    expect(detectColorCapability({})).toBe("ansi16");
  });
});

describe("resolveSpinnerFrames", () => {
  it("returns a known style's frames", () => {
    expect(resolveSpinnerFrames("line")).toEqual(["|", "/", "-", "\\"]);
    expect(resolveSpinnerFrames("braille")).toEqual([...TUI_SPINNER_FRAMES]);
  });
  it("falls back to braille for an unknown style", () => {
    expect(resolveSpinnerFrames("nope")).toEqual([...TUI_SPINNER_FRAMES]);
  });
  it("every catalogued style has single-width frames (stable layout)", () => {
    for (const name of SPINNER_STYLE_NAMES) {
      for (const f of resolveSpinnerFrames(name)) {
        expect([...f]).toHaveLength(1);
      }
    }
  });
});
