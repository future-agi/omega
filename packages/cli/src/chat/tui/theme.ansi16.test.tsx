/**
 * rd-R5 — on a 16-colour terminal Ink downsamples hex to the nearest ANSI-16 code, and palette greys land on
 * black (30) or white (37/97): invisible on a dark or a light ground. FORCE_COLOR=1 on a plain xterm (no
 * COLORTERM/TERM_PROGRAM, which raise chalk's level past the forced minimum) pins Ink/chalk to 16 colours;
 * Ink and React load dynamically so the level is read after it is set.
 */
import { afterEach, describe, expect, it } from "vitest";

const COLD_IMPORT_BUDGET_MS = 60_000;
const GROUNDS = ["dark", "light", undefined] as const;
const VANISHING: Record<string, readonly string[]> = {
  dark: ["30"],
  light: ["37", "97"],
  unknown: ["30", "37", "97"],
};

const SIXTEEN_COLOUR_ENV: Record<string, string | undefined> = {
  FORCE_COLOR: "1",
  TERM: "xterm",
  COLORTERM: undefined,
  TERM_PROGRAM: undefined,
  WT_SESSION: undefined,
  CI: undefined,
};

describe("palettes on a 16-colour terminal", () => {
  const saved = Object.fromEntries(
    Object.keys(SIXTEEN_COLOUR_ENV).map((key) => [key, process.env[key]]),
  );
  const assign = (values: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  afterEach(async () => {
    assign(saved);
    const { setTuiColorCapability, setAutoThemeBackground } = await import("./theme.js");
    setTuiColorCapability(undefined);
    setAutoThemeBackground(undefined);
  });

  it(
    "no theme on any ground draws muted, dim or border in a colour that vanishes there",
    async () => {
      assign(SIXTEEN_COLOUR_ENV);
      const { renderToString, Text } = await import("ink");
      const React = await import("react");
      const theme = await import("./theme.js");
      const sgr = (color: string): string | undefined =>
        // biome-ignore lint/suspicious/noControlCharactersInRegex: matching the SGR escape is the point
        /\u001b\[(\d+)m/.exec(renderToString(React.createElement(Text, { color }, "x")))?.[1];

      expect(
        theme.colorCapabilityOfFrame(
          renderToString(React.createElement(Text, { color: "#ff0000" }, "x")),
        ),
      ).toBe("ansi16");
      theme.setTuiColorCapability("ansi16");
      let greyed = 0;
      for (const ground of GROUNDS) {
        theme.setAutoThemeBackground(ground);
        for (const name of theme.TUI_THEME_NAMES) {
          const palette = theme.resolveTuiTheme(name);
          expect(theme.resolveTuiTheme(name), `${name} stable`).toBe(palette);
          for (const field of ["muted", "dim", "border"] as const) {
            const code = sgr(palette[field]);
            expect(
              VANISHING[ground ?? "unknown"],
              `${name}.${field} on ${ground ?? "unknown"}`,
            ).not.toContain(code);
            if (palette[field] === "gray") greyed += 1;
          }
        }
      }
      expect(greyed).toBeGreaterThan(0);

      // The reimplemented downsample agrees with what chalk really emits for every shipped hex.
      theme.setTuiColorCapability(undefined);
      for (const ground of GROUNDS) {
        theme.setAutoThemeBackground(ground);
        for (const name of theme.TUI_THEME_NAMES) {
          for (const value of Object.values(theme.resolveTuiTheme(name))) {
            if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) {
              expect(String(theme.ansi16ForegroundCode(value)), value).toBe(sgr(value));
            }
          }
        }
      }
    },
    COLD_IMPORT_BUDGET_MS,
  );

  it("named regressions: dark auto, light auto and forge get grey where they went black or white", async () => {
    const theme = await import("./theme.js");
    theme.setTuiColorCapability("ansi16");
    theme.setAutoThemeBackground("dark");
    expect(theme.resolveTuiTheme("auto")).toMatchObject({ dim: "gray", border: "gray" });
    expect(theme.resolveTuiTheme("forge")).toMatchObject({ dim: "gray", border: "gray" });
    theme.setAutoThemeBackground("light");
    expect(theme.resolveTuiTheme("auto").border).toBe("gray");
    theme.setAutoThemeBackground(undefined);
    expect(theme.resolveTuiTheme("auto")).toMatchObject({
      muted: "gray",
      dim: "gray",
      border: "gray",
    });
  });

  it("richer terminals keep the exact palettes", async () => {
    const theme = await import("./theme.js");
    for (const capability of ["truecolor", "ansi256", "mono", undefined] as const) {
      theme.setTuiColorCapability(capability);
      expect(theme.resolveTuiTheme("auto")).toBe(theme.neutralTuiTheme);
      theme.setAutoThemeBackground("dark");
      expect(theme.resolveTuiTheme("auto")).toBe(theme.defaultTuiTheme);
      theme.setAutoThemeBackground(undefined);
    }
  });

  it("classifies the probe frame by the SGR chalk emitted", async () => {
    const { colorCapabilityOfFrame } = await import("./theme.js");
    expect(colorCapabilityOfFrame("\u001b[38;2;255;0;0mx\u001b[39m")).toBe("truecolor");
    expect(colorCapabilityOfFrame("\u001b[38;5;196mx\u001b[39m")).toBe("ansi256");
    expect(colorCapabilityOfFrame("\u001b[91mx\u001b[39m")).toBe("ansi16");
    expect(colorCapabilityOfFrame("x")).toBe("mono");
  });
});
