import { describe, expect, it } from "vitest";
import { lineColours } from "./line-colours.js";
import { BRAILLE_SPINNER_FRAMES, chatStyle, resolveChatColor, sectionRule } from "./theme.js";
import { contrastRatio as contrast, fixedColourHex } from "./tui/readable-palette.js";
import type { ChatCommandIo } from "./types.js";

/** The colour an SGR code of the line chat shows, `#rrggbb`. */
function shown(code: string): string {
  const exact = /38;2;(\d+);(\d+);(\d+)m/.exec(code);
  if (exact !== null) return `#${exact.slice(1).map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`;
  return fixedColourHex(Number(/38;5;(\d+)m/.exec(code)?.[1]));
}

describe("chat theme", () => {
  it("chatStyle is a no-op when color is off and wraps in ANSI when on", () => {
    const off = chatStyle(false);
    const on = chatStyle(true, { COLORTERM: "truecolor", COLORFGBG: "7;0" });
    expect(off.accent("x")).toBe("x");
    expect(off.bold("x")).toBe("x");
    expect(on.accent("x")).toBe("\x1b[38;2;212;160;106mx\x1b[0m");
    expect(on.bold("x")).toBe("\x1b[1mx\x1b[0m");
    expect(on.muted("x")).toBe("\x1b[38;2;167;167;167mx\x1b[0m");
    expect(on.dim("x")).toBe("\x1b[38;2;147;147;147mx\x1b[0m");
  });

  // "Bright black" is the background itself in several terminal schemes, and the faint attribute halves the contrast.
  it.each([
    ["a dark terminal", { COLORFGBG: "7;0" }, ["#000000", "#1e1e1e", "#282c34"]],
    ["a light terminal", { COLORFGBG: "0;15" }, ["#ffffff", "#fdf6e3"]],
    ["a terminal that does not say", {}, ["#000000", "#ffffff"]],
  ] as const)("on %s every colour of the line chat has a contrast of at least 4.5 to 1, exact or as one of 256", (_name, env, grounds) => {
    const silent = Object.keys(env).length === 0;
    for (const COLORTERM of ["truecolor", ""]) {
      const { line, diff } = lineColours({ ...env, COLORTERM });
      for (const [name, code] of [...Object.entries(line), ...Object.entries(diff)]) {
        if (silent && ["muted", "dim", "header"].includes(name)) {
          expect(code, `${name}: no grey reads on every background, so it is the terminal's own text colour`).toBe("");
          continue;
        }
        for (const ground of grounds) expect(contrast(shown(code), ground), `${name} ${JSON.stringify(code)} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("an answer's hues are a dark terminal's own; on a light one, and on one that does not say, they are hues that read there", () => {
    expect(lineColours({ COLORFGBG: "7;0" }).answer.green).toBe("\x1b[32m");
    for (const [env, grounds] of [[{ COLORFGBG: "0;15" }, ["#ffffff"]], [{}, ["#000000", "#ffffff"]]] as const) {
      for (const COLORTERM of ["truecolor", ""]) {
        for (const code of Object.values(lineColours({ ...env, COLORTERM }).answer)) {
          for (const ground of grounds) expect(contrast(shown(code), ground), `${JSON.stringify(code)} on ${ground}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("resolveChatColor honors explicit io.color, then TTY + NO_COLOR", () => {
    expect(resolveChatColor({ color: true } as ChatCommandIo)).toBe(true);
    expect(resolveChatColor({ color: false } as ChatCommandIo)).toBe(false);
    expect(resolveChatColor({ isTty: true, env: {} } as ChatCommandIo, true)).toBe(true);
    expect(resolveChatColor({ isTty: true, env: { NO_COLOR: "1" } } as ChatCommandIo, true)).toBe(false);
    expect(resolveChatColor({} as ChatCommandIo, false)).toBe(false);
  });

  it("uses premium braille spinner frames (not ASCII)", () => {
    expect(BRAILLE_SPINNER_FRAMES[0]).toBe("⠋");
    expect(BRAILLE_SPINNER_FRAMES).toHaveLength(10);
    expect(BRAILLE_SPINNER_FRAMES).not.toContain("-");
  });

  it("sectionRule fills to width and is muted when colored", () => {
    const plain = sectionRule("sessions", 30, chatStyle(false));
    expect(plain.startsWith("── sessions ")).toBe(true);
    expect(plain).toHaveLength(30);
    const colored = sectionRule("x", 10, chatStyle(true));
    expect(colored).toContain(lineColours().line.muted);
  });
});
