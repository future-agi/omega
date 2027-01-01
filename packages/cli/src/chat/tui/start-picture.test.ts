import { afterEach, describe, expect, it } from "vitest";
import {
  cardFitsBelow,
  rowsAboveStart,
  showFor,
  starSize,
  startLook,
  type StartLookInput,
  startMoves,
} from "./start-picture.js";
import { setAutoThemeBackground } from "./theme.js";

const ITERM = {
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
  TERM_PROGRAM: "iTerm.app",
  TERM_PROGRAM_VERSION: "3.7.10",
  LANG: "en_US.UTF-8",
};
const look = (env: StartLookInput["env"] = {}, more: Partial<StartLookInput> = {}) =>
  startLook({
    env: { ...ITERM, ...env },
    depth: "truecolor",
    skin: undefined,
    isPlain: false,
    isTTY: true,
    ...more,
  });

afterEach(() => setAutoThemeBackground(undefined));

describe("which star a start has", () => {
  it("is drawn in all colours, with the glow only where the terminal has said its background", () => {
    expect(look()).toEqual({ isLight: false, signs: "sixths", colours: "all" });
    setAutoThemeBackground("dark", "#1c1c20");
    expect(look()).toEqual({
      isLight: false,
      signs: "sixths",
      colours: "all",
      ground: [28, 28, 32],
    });
    setAutoThemeBackground("light", "#ffffff");
    expect(look()).toMatchObject({ isLight: true, ground: [255, 255, 255] });
    setAutoThemeBackground("light");
    expect(look()).toEqual({ isLight: true, signs: "sixths", colours: "all" });
  });

  it("takes the finer signs only where the terminal draws them itself", () => {
    for (const env of [
      { TERM_PROGRAM: "ghostty" },
      { TERM_PROGRAM: "WezTerm" },
      { TERM_PROGRAM: "", TERM: "xterm-kitty" },
    ])
      expect(look(env)).toMatchObject({ signs: "sixths" });
    for (const env of [
      { TERM_PROGRAM: "Apple_Terminal" },
      { TERM_PROGRAM: "vscode" },
      { TERM_PROGRAM: "tmux" },
      { TERM_PROGRAM: "" },
      { TERM_PROGRAM_VERSION: "3.4.23" },
    ]) {
      expect(look(env)).toMatchObject({ signs: "quarters" });
    }
  });

  it("is a line drawing without colour and on sixteen of them, and has the fixed colours on 256", () => {
    expect(look({ NO_COLOR: "1" })).toBe("drawing");
    expect(look({}, { depth: "ansi16" })).toBe("drawing");
    expect(look({}, { depth: "ansi256" })).toMatchObject({ colours: "256" });
  });

  it("is not there in a pipe, in CI, on a dumb terminal, for a screen reader, without UTF-8 or under another mark", () => {
    expect(look({}, { isTTY: false })).toBeUndefined();
    expect(look({ CI: "true" })).toBeUndefined();
    expect(look({ TERM: "dumb" })).toBeUndefined();
    expect(look({}, { isPlain: true })).toBeUndefined();
    expect(look({ LANG: "C" })).toBeUndefined();
    expect(look({ LC_ALL: "de_DE.ISO-8859-1" })).toBeUndefined();
    expect(look({}, { skin: "mono" })).toBeUndefined();
    expect(look({}, { skin: "neon" })).toBeDefined();
    expect(look({ LANG: undefined })).toBeDefined();
  });

  it("moves only where it can and may", () => {
    const moves = (
      env: StartLookInput["env"],
      level: "full" | "reduced" | "off" = "full",
      isTTY = true,
    ) => startMoves({ ...ITERM, ...env }, level, isTTY);
    for (const env of [
      {},
      { TERM_PROGRAM: "ghostty" },
      { TERM_PROGRAM: "vscode" },
      { TERM_PROGRAM: "", TERM: "xterm-kitty" },
      { TERM_PROGRAM: "", WT_SESSION: "1" },
    ])
      expect(moves(env)).toBe(true);
    // A terminal that shows a frame row by row would flicker.
    for (const env of [
      { TERM_PROGRAM: "Apple_Terminal" },
      { TERM_PROGRAM: "" },
      { TMUX: "/tmp/tmux-501/default,1,0" },
    ])
      expect(moves(env)).toBe(false);
    for (const level of ["reduced", "off"] as const) expect(moves({}, level)).toBe(false);
    expect(moves({ OMEGA_REDUCED_MOTION: "1" })).toBe(false);
    expect(moves({ SSH_CONNECTION: "10.0.0.1 50 10.0.0.2 22" })).toBe(false);
    expect(moves({}, "full", false)).toBe(false);
  });

  it("knows a first start and the first one after an update from any other", () => {
    expect(showFor(undefined, "1.14.2")).toBe("arrives");
    expect(showFor("1.14.1", "1.14.2")).toBe("arrives");
    expect(showFor("1.14.2", "1.14.2")).toBe("stands");
  });

  it("is large wherever it has room, small in a window of 80 by 24, and nowhere under 60 columns or 21 rows", () => {
    for (const [columns, rows] of [[220, 50], [140, 42], [120, 36], [100, 34]] as const)
      expect(starSize(columns, rows), `${columns} by ${rows}`).toBe("large");
    for (const [columns, rows] of [[220, 33], [100, 33], [99, 50], [80, 24], [60, 21]] as const)
      expect(starSize(columns, rows), `${columns} by ${rows}`).toBe("small");
    expect(starSize(59, 50)).toBeUndefined();
    expect(starSize(80, 20)).toBeUndefined();
  });
});

describe("the place of the start in the full-screen chat", () => {
  it("hangs in the middle of what is free above the box, and higher where the longest list needs the rows", () => {
    expect(rowsAboveStart("large", 200, 80)).toBe(25);
    expect(rowsAboveStart("large", 200, 50)).toBe(10);
    expect(rowsAboveStart("large", 140, 42)).toBe(2);
    expect(rowsAboveStart("large", 120, 34)).toBe(1);
    expect(rowsAboveStart("small", 80, 24)).toBe(1);
    expect(rowsAboveStart("small", 80, 21)).toBe(0);
    expect(rowsAboveStart(undefined, 200, 50)).toBe(1); // words alone begin where every chat does
  });

  it("leaves 18 rows below the star for a question in every window that shows the whole start", () => {
    for (let rows = 40; rows <= 120; rows += 1)
      expect(cardFitsBelow("large", 150, rows), `${rows} rows`).toBe(true);
    expect(cardFitsBelow("large", 149, 39)).toBe(false);
    expect(cardFitsBelow("small", 149, 39)).toBe(true);
    expect(cardFitsBelow("small", 80, 24)).toBe(false);
  });
});
