import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { TOKENS } from "./theme-tokens.js";

/**
 * The TUI experience audit's repros for X02, X12 and X13 (ROB-01, ROB-07, ROB-02), against the CLI
 * itself under a real pseudo-terminal that answers colour queries the way a terminal does
 * (scripts/tui-e2e/appearance_pty.py). The CLI runs from source through tsx, so no build is needed;
 * the model is the offline echo backend, whose answer shows exactly what the model was sent.
 *
 *   X02  fresh install, macOS Terminal profile (TERM_PROGRAM=Apple_Terminal, no COLORTERM), a white
 *        background: the chat must ask (OSC 11), and draw the answer in the terminal's own foreground,
 *        never in near-white and never on a near-black slab.
 *   X12  theme `auto`, a link that answers 0.7 s late: the answer must not be typed into the prompt.
 *   X13  NO_COLOR=1: not one colour SGR in the whole byte stream.
 *   TERM=dumb: the terminal is never asked, so the launch never waits for an answer. Such a terminal gets the line chat;
 *        `--tui` opens the full chat there all the same.
 *   ruling 272: an explicitly chosen (saved) theme is drawn when nothing
 *        says which background the terminal has (no answer, or TERM=dumb with colour forced; a plain
 *        TERM=dumb launch writes no colour at all); with nothing chosen, `auto` keeps its fallback.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../../../../..");
const ENTRY = path.resolve(here, "../../index.ts");
const BUILT_CLI = path.resolve(here, "../../../dist/index.js");
const TSX_LOADER = path.join(REPO, "node_modules/tsx/dist/loader.mjs");
const TSCONFIG = path.resolve(here, "../../../tsconfig.json");
const DRIVER = path.resolve(here, "../../../scripts/tui-e2e/appearance_pty.py");
const ESC = String.fromCharCode(27);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface PtyRun {
  readonly ok: boolean;
  readonly failedWait: string | null;
  readonly osc11Queries: number;
  readonly da1Queries: number;
  readonly raw: string;
  readonly transcript: string;
  readonly home: string;
}

/**
 * Start `omega chat` (echo backend) in a fresh HOME / OMEGA_HOME / OMEGA_BRAIN_DIR and drive it. The
 * driver runs as a child process the test awaits, so the test worker's event loop stays free meanwhile.
 */
function drive(input: {
  readonly env?: Record<string, string>;
  readonly files?: Record<string, string>;
  readonly osc11?: string;
  /** false: it says that colour and takes no other one, as the terminal inside an editor does. */
  readonly takes?: boolean;
  /** The start of the built program without any flag that makes it wait, as most people type it. */
  readonly ordinary?: boolean;
  /** `--tui`: the full chat also where a start without it takes the line chat. */
  readonly tui?: boolean;
  /** false: the terminal answers DA1 neither (it answers nothing at all, so the launch waits out its bound). */
  readonly da1?: boolean;
  readonly delay?: number;
  readonly steps: readonly unknown[];
}): Promise<PtyRun> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-appearance-pty-"));
  roots.push(root);
  const home = path.join(root, "home");
  const ws = path.join(root, "ws");
  for (const dir of [home, ws, path.join(root, "brain"), path.join(root, "tmp")]) mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(input.files ?? {})) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
  const scenario = {
    // A Node flag such as --import, and a flag that has to be asked about, take the longer start.
    argv: input.ordinary === true ? [process.execPath, BUILT_CLI, "chat", "--backend", "gateway", "--model", "stub-model", "--no-onboarding"] : [process.execPath, "--import", TSX_LOADER, ENTRY, "chat", "--backend", "echo", "--model", "echo",
      "--no-onboarding", "--trust-directory", "trusted", ...(input.tui === true ? ["--tui"] : [])],
    cwd: ws,
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: path.join(root, "brain"),
      TMPDIR: `${path.join(root, "tmp")}/`,
      TERM: "xterm-256color",
      TERM_PROGRAM: "Apple_Terminal",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: TSCONFIG,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      NO_UPDATE_NOTIFIER: "1",
      OMEGA_TELEMETRY: "0",
      ...(input.ordinary === true ? { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL_API_KEY: "stub-key-not-a-credential", OMEGA_MODEL: "stub-model" } : {}),
      OMEGA_PRODUCT_ROOT: "/nonexistent-noee",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
    cols: 80,
    rows: 20, // too low for the star, which has colours of its own (start-star.test.ts): these tests are about words
    osc11: input.osc11 ?? null,
    osc11Delay: input.delay ?? 0,
    osc11Takes: input.takes ?? true,
    da1: input.da1 ?? true,
    da1Delay: input.delay ?? 0,
    steps: input.steps,
  };
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", DRIVER, JSON.stringify(scenario)], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve({ ...(JSON.parse(stdout) as Omit<PtyRun, "home">), home });
      } catch (error) {
        reject(error);
      }
    });
  });
}

/** Each SGR's parameters, in stream order. */
function sgrRuns(raw: string): number[][] {
  return [...raw.matchAll(new RegExp(`${ESC}\\[([0-9;:]*)m`, "g"))].map((m) =>
    (m[1] ?? "").length === 0 ? [0] : (m[1] ?? "").split(/[;:]/).map(Number));
}

/** sRGB of an xterm-256 index. */
function xterm256(n: number): [number, number, number] {
  const basic: [number, number, number][] = [[0, 0, 0], [205, 0, 0], [0, 205, 0], [205, 205, 0], [0, 0, 238], [205, 0, 205],
    [0, 205, 205], [229, 229, 229], [127, 127, 127], [255, 0, 0], [0, 255, 0], [255, 255, 0], [92, 92, 255], [255, 0, 255],
    [0, 255, 255], [255, 255, 255]];
  if (n < 16) return basic[n] ?? [0, 0, 0];
  if (n >= 232) return [8 + 10 * (n - 232), 8 + 10 * (n - 232), 8 + 10 * (n - 232)];
  const steps = [0, 95, 135, 175, 215, 255];
  const i = n - 16;
  return [steps[Math.floor(i / 36)] ?? 0, steps[Math.floor(i / 6) % 6] ?? 0, steps[i % 6] ?? 0];
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number): number => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Every colour the stream sets, as { kind, code, rgb } (named colours mapped through the xterm palette). */
function coloursSet(raw: string): { kind: "fg" | "bg"; code: string; rgb: [number, number, number] }[] {
  const out: { kind: "fg" | "bg"; code: string; rgb: [number, number, number] }[] = [];
  for (const run of sgrRuns(raw)) {
    for (let i = 0; i < run.length; i += 1) {
      const code = run[i] ?? 0;
      const kind = code === 38 || (code >= 30 && code <= 37) || (code >= 90 && code <= 97) ? "fg" : "bg";
      if (code === 38 || code === 48) {
        const extended = run[i + 1] === 5
          ? xterm256(run[i + 2] ?? 0)
          : [run[i + 2] ?? 0, run[i + 3] ?? 0, run[i + 4] ?? 0] as [number, number, number];
        out.push({ kind, code: run.slice(i, i + (run[i + 1] === 5 ? 3 : 5)).join(";"), rgb: extended });
        i += run[i + 1] === 5 ? 2 : 4;
      } else if ((code >= 30 && code <= 37) || (code >= 40 && code <= 47)) {
        out.push({ kind, code: String(code), rgb: xterm256(code % 10) });
      } else if ((code >= 90 && code <= 97) || (code >= 100 && code <= 107)) {
        out.push({ kind, code: String(code), rgb: xterm256(8 + (code % 10)) });
      }
    }
  }
  return out;
}

/** The SGR codes that set or reset a colour: 30-49, 90-97, 100-107 (38 and 48 included). */
function colourCodes(raw: string): number[] {
  const out: number[] = [];
  for (const run of sgrRuns(raw)) {
    for (let i = 0; i < run.length; i += 1) {
      const code = run[i] ?? 0;
      if ((code >= 30 && code <= 49) || (code >= 90 && code <= 97) || (code >= 100 && code <= 107)) out.push(code);
      if (code === 38 || code === 48) i += run[i + 1] === 5 ? 2 : 4;
    }
  }
  return out;
}

/** The foreground in force where `needle` first appears in the stream ("default" or the SGR). */
function foregroundAt(raw: string, needle: string): string {
  const at = raw.indexOf(needle);
  expect(at, `"${needle}" reached the terminal`).toBeGreaterThanOrEqual(0);
  let fg = "default";
  for (const run of sgrRuns(raw.slice(0, at))) {
    for (let i = 0; i < run.length; i += 1) {
      const code = run[i] ?? 0;
      if (code === 0 || code === 39) fg = "default";
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) fg = String(code);
      else if (code === 38) {
        const width = run[i + 1] === 5 ? 2 : 4;
        fg = run.slice(i, i + 1 + width).join(";");
        i += width;
      } else if (code === 48) i += run[i + 1] === 5 ? 2 : 4;
    }
  }
  return fg;
}

const WHITE = "rgb:ffff/ffff/ffff";

/** Every colour that the first screen sets, sorted. */
const startColours = (raw: string): string[] => [...new Set(coloursSet(raw).map(({ code }) => code))].sort();

/** The words of each half of the look. */
const wordsOf = (half: "dark" | "light"): ReadonlySet<string> =>
  new Set(Object.values(TOKENS).map((token) => `38;2;${[1, 3, 5].map((at) => Number.parseInt(token[half].slice(at, at + 2), 16)).join(";")}`));
const [DARK, LIGHT] = [wordsOf("dark"), wordsOf("light")];
/** The accent where nothing is known of the window. */
const NEUTRAL = "38;2;84;105;239";
/** The first screen has the words of this half and none of the other one. What flows from one colour to the next is in between. */
function expectStart(raw: string, half: ReadonlySet<string>): void {
  const seen = startColours(raw);
  expect(seen.filter((code) => half.has(code)).length).toBeGreaterThan(1);
  const other = half === DARK ? LIGHT : DARK;
  expect(seen.filter((code) => code === NEUTRAL || (other.has(code) && !half.has(code)))).toEqual([]);
}
const SAVED = (theme: string): Record<string, string> => ({ "home/.omega/tui-preferences.json": `${JSON.stringify({ theme })}\n` });
const FIRST_SCREEN = [["wait", "Ask anything", 150], ["sleep", 1]] as const;
/** The program as people start it asks about the folder first. */
const FOLDER_QUESTION = [["wait", "Enter chooses", 150], ["sleep", 1]] as const;

describe("readable on any terminal, through a real PTY (X02, X12, X13)", () => {
  it("X02 — a fresh install on a white macOS Terminal asks the background and draws the answer in the dark words of the light look", async () => {
    const run = await drive({
      env: {},
      osc11: WHITE,
      steps: [["wait", "Ask anything", 150], ["sleep", 1], ["send", "hello light"], ["sleep", 0.3], ["send", "\r"],
        ["wait", "Echo: hello light", 60]],
    });
    expect(run.failedWait).toBeNull();
    expect([run.osc11Queries, run.da1Queries]).toEqual([2, 2]); // its own background, and whether it takes another one
    expect(foregroundAt(run.raw, "Echo: hello light")).toMatch(/^38;5;23[2-9]$/u); // was 38;5;254 (#e4e4e4 on white)
    // The edges of a surface are half rows in the colour of its fill, and no words.
    const fills = new Set(coloursSet(run.raw).filter((c) => c.kind === "bg").map((c) => c.code.replace(/^48/u, "38")));
    const nearWhiteText = coloursSet(run.raw).filter((c) => c.kind === "fg" && luminance(c.rgb) > 0.7 && !fills.has(c.code)).map((c) => c.code);
    expect(nearWhiteText, "no near-white foreground on a white terminal").toEqual([]);
    const darkSlab = coloursSet(run.raw).filter((c) => c.kind === "bg" && luminance(c.rgb) < 0.1).map((c) => c.code);
    expect(darkSlab, "no near-black fill on a white terminal").toEqual([]); // was 48;5;233
    // The measurement is kept for this terminal program, so a launch whose query goes unanswered still knows.
    const prefs = JSON.parse(readFileSync(path.join(run.home, ".omega", "tui-preferences.json"), "utf8")) as {
      backgrounds?: Record<string, string>;
    };
    expect(prefs.backgrounds).toEqual({ Apple_Terminal: "light" });
  }, 300_000);

  it.each([["at once", 0], ["a second late", 1]])("an ordinary start asks once and waits for nothing; a light window that answers %s", async (_when, delay) => {
    const run = await drive({ ordinary: true, env: { COLORTERM: "truecolor" }, osc11: WHITE, delay,
      steps: [["wait", "Enter chooses", 150], ["sleep", 1], ["send", "\u001b"], ["wait", "Ask anything", 60], ["send", "hello"], ["sleep", 1]] });
    expect(run.failedWait).toBeNull();
    expect([run.osc11Queries, run.da1Queries]).toEqual([2, 2]); // its own background, and whether it takes another one
    const set = coloursSet(run.raw).map((colour) => colour.code);
    // The question goes out before the chat is loaded, so a quick answer is there for the first picture.
    if (delay === 0) expect([set.some((code) => LIGHT.has(code)), set.includes(NEUTRAL)]).toEqual([true, false]);
    expect(run.transcript).toContain("hello");
    expect(run.transcript).not.toMatch(/11;rgb|ffff|62;22/u);
    // The settings keep the version of this start (whats-new.ts), and nothing of the answer: it counts for this start only.
    const settings = path.join(run.home, ".omega", "tui-preferences.json");
    expect(Object.keys(existsSync(settings) ? (JSON.parse(readFileSync(settings, "utf8")) as object) : {})).toEqual(["startedVersion"]);
  }, 300_000);

  it.each([["#ffffff", WHITE], ["#000000", "rgb:0000/0000/0000"]])("a window that says %s and takes no other colour may be any window: words that read on both", async (_colour, osc11) => {
    const run = await drive({ ordinary: true, env: { COLORTERM: "truecolor" }, osc11, takes: false,
      steps: [["wait", "Enter chooses", 150], ["sleep", 1], ["send", "\u001b"], ["wait", "Ask anything", 60], ["send", "hello"], ["sleep", 1]] });
    expect(run.failedWait).toBeNull();
    const set = new Set(coloursSet(run.raw).map((colour) => colour.code));
    expect(set.has(NEUTRAL)).toBe(true);
    expect([...set].filter((code) => DARK.has(code) || LIGHT.has(code))).toEqual([]);
    expect(run.transcript).not.toMatch(/11;rgb|62;22/u);
  }, 300_000);

  it("in GNU screen no colour has 24 bit, whatever the terminal around it can", async () => {
    const run = await drive({ ordinary: true, env: { COLORTERM: "truecolor", TERM: "screen.xterm-256color", STY: "1.test" }, osc11: WHITE, takes: false,
      steps: [...FOLDER_QUESTION, ["send", "\u001b"], ["wait", "Ask anything", 60], ["send", "hello"], ["sleep", 1]] });
    expect(run.failedWait).toBeNull();
    expect(coloursSet(run.raw).length).toBeGreaterThan(0);
    expect(coloursSet(run.raw).map((colour) => colour.code).filter((code) => /^[34]8;2/u.test(code))).toEqual([]);
  }, 300_000);

  it("X12 — theme auto over a link that answers 0.7 s late: the answer is never typed into the prompt or sent", async () => {
    const run = await drive({
      files: { "home/.omega/tui-preferences.json": "{\"theme\":\"auto\"}\n" },
      osc11: WHITE,
      delay: 0.7,
      steps: [["wait", "Ask anything", 150], ["sleep", 1.5], ["send", "hello late"], ["sleep", 0.3], ["send", "\r"],
        ["wait", "Echo: hello late", 60]],
    });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(1);
    expect(run.transcript).not.toContain("11;rgb"); // was `]11;rgb:ffff/ffff/ffff\hello late`, echoed by the model
    expect(run.transcript).not.toContain("[?62;22c");
    expect(run.transcript).toContain("Echo: hello late");
  }, 300_000);

  it("X13 — NO_COLOR=1 writes not one colour SGR in the whole session", async () => {
    const run = await drive({
      env: { NO_COLOR: "1" },
      steps: [["wait", "Ask anything", 150], ["sleep", 1], ["send", "hello mono"], ["sleep", 0.3], ["send", "\r"],
        ["wait", "Echo: hello mono", 60]],
    });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(0); // NO_COLOR never asks
    expect(colourCodes(run.raw)).toEqual([]); // was ESC[37m x280, ESC[90m x195, ESC[97m x8
    expect(sgrRuns(run.raw).flat()).toContain(1); // bold says what matters
  }, 300_000);

  it.each([["the line chat, as such a terminal starts", false, "Write what you want done"], ["the full chat, asked for with --tui", true, "Ask anything"]])("TERM=dumb — a fresh install is never asked, though this terminal would answer both queries: %s", async (_which, tui, ready) => {
    const run = await drive({
      tui,
      env: { TERM: "dumb" },
      osc11: WHITE,
      steps: [["wait", ready, 150], ["sleep", 1], ["send", "hello dumb"], ["sleep", 0.3], ["send", "\r"],
        ["wait", "Echo: hello dumb", 60]],
    });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(0); // was 1: a TERM=dumb launch (Emacs `M-x shell`) got ESC]11;? and CSI c
    expect(run.da1Queries).toBe(0); // was 1
    expect(run.raw).not.toContain(`${ESC}]11;?`);
    expect(run.transcript).toContain("Echo: hello dumb");
    if (!tui) expect(run.raw).not.toContain(ESC); // lines and nothing else
  }, 300_000);

  it("ruling 272 — a saved `/theme dark` on a terminal that answers nothing: asked once, and the screen is drawn in the dark theme", async () => {
    const run = await drive({ files: SAVED("dark"), env: { COLORTERM: "truecolor" }, da1: false, steps: FIRST_SCREEN });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(1); // asked; no OSC 11 and no DA1 answer, so the launch waited out its bound
    expect(run.da1Queries).toBe(1);
    expectStart(run.raw, DARK);
  }, 300_000);

  it("ruling 272 — a saved `/theme dark` under TERM=dumb (never asked), colour forced: the screen is drawn in the dark theme", async () => {
    const run = await drive({ tui: true, files: SAVED("dark"), env: { TERM: "dumb", FORCE_COLOR: "3" }, osc11: WHITE, steps: FIRST_SCREEN });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(0); // never asked, though this terminal would answer
    expect(run.da1Queries).toBe(0);
    expectStart(run.raw, DARK);
  }, 300_000);

  it("ruling 272 — a saved `/theme dark` under TERM=dumb without FORCE_COLOR: never asked, and no colour at all, as before", async () => {
    const run = await drive({ tui: true, files: SAVED("dark"), env: { TERM: "dumb" }, osc11: WHITE, steps: FIRST_SCREEN });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(0);
    expect(run.da1Queries).toBe(0);
    expect(colourCodes(run.raw)).toEqual([]); // chalk writes no colour under TERM=dumb unless FORCE_COLOR turns it on
  }, 300_000);

  it("ruling 272 — a saved `/theme light` on a terminal that answers nothing: the screen is drawn in the light theme", async () => {
    const run = await drive({ files: SAVED("light"), env: { COLORTERM: "truecolor" }, da1: false, steps: FIRST_SCREEN });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(1);
    expectStart(run.raw, LIGHT);
  }, 300_000);

  it("control: a fresh install (no theme chosen) on a terminal that answers nothing keeps the neutral fallback", async () => {
    const run = await drive({ env: { COLORTERM: "truecolor" }, da1: false, steps: FIRST_SCREEN });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(1);
    expect(startColours(run.raw)).toContain(NEUTRAL);
    expect(startColours(run.raw).filter((code) => DARK.has(code) || LIGHT.has(code))).toEqual([]);
  }, 300_000);

  it("control: NO_COLOR with a saved `/theme dark` is never asked and writes not one colour SGR", async () => {
    const run = await drive({ files: SAVED("dark"), env: { NO_COLOR: "1", COLORTERM: "truecolor" }, da1: false, steps: FIRST_SCREEN });
    expect(run.failedWait).toBeNull();
    expect(run.osc11Queries).toBe(0);
    expect(colourCodes(run.raw)).toEqual([]);
  }, 300_000);
});
