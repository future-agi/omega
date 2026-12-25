import { describe, expect, it } from "vitest";
import { resolveSkin, applySkin, TUI_SKINS, SKIN_NAMES, DEFAULT_SKIN_NAME, DEFAULT_SKIN_MARK, DEFAULT_SKIN_WORDMARK } from "./skin.js";
import { defaultTuiTheme, lightTuiTheme, plainTuiTheme, readableOnThisTerminal, TERMINAL_DEFAULT_FOREGROUND } from "./theme.js";

describe("resolveSkin", () => {
  it("resolves each shipped skin (case-insensitive)", () => {
    expect(resolveSkin("default")?.name).toBe("default");
    expect(resolveSkin("mono")?.name).toBe("mono");
    expect(resolveSkin("NEON")?.name).toBe("neon");
    expect(resolveSkin("Paper")?.name).toBe("paper");
  });
  it("returns undefined for an unknown skin (caller errors)", () => {
    expect(resolveSkin("nonsense")).toBeUndefined();
    expect(resolveSkin("")).toBeUndefined();
  });
  it("SKIN_NAMES lists every skin and includes the default", () => {
    expect(SKIN_NAMES).toEqual(TUI_SKINS.map((s) => s.name));
    expect(SKIN_NAMES).toContain(DEFAULT_SKIN_NAME);
  });
  it("every skin declares a mark, wordmark, label + description (no blank banner/list row)", () => {
    for (const s of TUI_SKINS) {
      expect(s.mark.length).toBeGreaterThan(0);
      expect(s.wordmark.length).toBeGreaterThan(0);
      expect(s.label.length).toBeGreaterThan(0);
      expect(s.description.length).toBeGreaterThan(0);
    }
  });
});

describe("applySkin", () => {
  it("default (empty overrides) returns the base theme as this terminal draws it", () => {
    const skin = resolveSkin(DEFAULT_SKIN_NAME)!;
    expect(skin.mark).toBe(DEFAULT_SKIN_MARK);
    expect(skin.wordmark).toBe(DEFAULT_SKIN_WORDMARK);
    expect(applySkin(readableOnThisTerminal(defaultTuiTheme), skin)).toEqual(readableOnThisTerminal(defaultTuiTheme));
  });
  it("overrides ONLY the declared branding accents, keeping every other token from the base theme", () => {
    const neon = resolveSkin("neon")!;
    const out = applySkin(defaultTuiTheme, neon);
    // overridden branding accents come from the skin
    expect(out.brand).toBe(neon.overrides.brand);
    expect(neon.overrides.highlight).toBe("#ff2fb9");
    expect(out.highlight).toBe("#ff41bf"); // the skin's pink, light enough for a #282c34 window
    expect(out.userPrefix).toBe(neon.overrides.userPrefix);
    // untouched tokens stay from the base theme
    expect(out.text).toBe(defaultTuiTheme.text);
    expect(out.danger).toBe(readableOnThisTerminal(defaultTuiTheme).danger);
    expect(out.panel).toBe(defaultTuiTheme.panel);
  });
  it("composes on top of ANY base theme (skin restyles accents, theme sets the rest)", () => {
    const mono = resolveSkin("mono")!;
    const out = applySkin(lightTuiTheme, mono);
    expect(out.accent).toBe("bold");            // skin accent wins over the light palette's blue
    expect(out.text).toBe(lightTuiTheme.text);  // light-theme body text preserved
    expect(out.danger).toBe(lightTuiTheme.danger);
  });
  it("is pure — the input theme is never mutated", () => {
    const before = { ...defaultTuiTheme };
    applySkin(defaultTuiTheme, resolveSkin("neon")!);
    expect(defaultTuiTheme).toEqual(before);
  });
});

describe("the mono skin is hueless on any terminal", () => {
  it("brand and the user's prefix are the terminal's own foreground, never `white` (invisible on a light terminal)", () => {
    const mono = resolveSkin("mono")!;
    expect(mono.overrides.brand).toBe(TERMINAL_DEFAULT_FOREGROUND); // was "white"
    expect(mono.overrides.userPrefix).toBe(TERMINAL_DEFAULT_FOREGROUND); // was "white"
    const onLight = applySkin(lightTuiTheme, mono);
    expect(onLight.brand).toBe(TERMINAL_DEFAULT_FOREGROUND);
    expect(onLight.userPrefix).toBe(TERMINAL_DEFAULT_FOREGROUND);
  });

  it("its accents are bold and its glow dim, as in the plain palette: no colour value is left in the skin", () => {
    const mono = resolveSkin("mono")!;
    expect(mono.overrides).toEqual({
      brand: TERMINAL_DEFAULT_FOREGROUND, accent: "bold", accentBright: "bold", highlight: "bold",
      userPrefix: TERMINAL_DEFAULT_FOREGROUND, glow: "dim",
    });
    // So `/access on` (the plain theme under the mono skin) is exactly the plain palette.
    expect(applySkin(plainTuiTheme, mono)).toEqual(plainTuiTheme);
    for (const value of Object.values(mono.overrides)) {
      expect(["", "bold", "dim"], String(value)).toContain(value);
    }
  });

  it("control: the other skins are unchanged", () => {
    expect(resolveSkin("default")!.overrides).toEqual({});
    expect(resolveSkin("neon")!.overrides).toEqual({
      brand: "#39ff14", accent: "#00e5ff", accentBright: "#5cffff", highlight: "#ff2fb9", userPrefix: "#faff00", glow: "#39ff14",
    });
    expect(resolveSkin("paper")!.overrides).toEqual({
      brand: "#3f3f46", accent: "#52525b", accentBright: "#71717a", highlight: "#6d28d9", userPrefix: "#9d174d", glow: "#a1a1aa",
    });
  });
});
