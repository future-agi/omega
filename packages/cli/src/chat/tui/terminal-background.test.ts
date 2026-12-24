import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backgroundFromColorFgBg,
  backgroundFromEnvOverride,
  DA1_QUERY,
  findDa1Response,
  LIGHT_LUMA_THRESHOLD,
  lumaOf,
  nodeTerminalBackgroundIo,
  OSC11_DEFAULT_TIMEOUT_MS,
  OSC11_QUERY,
  parseOsc11Response,
  parseX11Color,
  persistTerminalBackgroundProfile,
  queryTerminalBackground,
  registeredTerminalBackground,
  resolveTerminalBackground,
  shouldQueryTerminalBackground,
  terminalProfileKey,
  typeaheadFromQueryBuffer,
  type TerminalBackground,
  type TerminalBackgroundIo,
} from "./terminal-background.js";
import {
  defaultTuiTheme,
  detectedAutoThemeBackground,
  forgeLightTuiTheme,
  forgeTuiTheme,
  lightTuiTheme,
  neutralTuiTheme,
  resolveTuiTheme,
  setAutoThemeBackground,
} from "./theme.js";

/** A scriptable tty: replies with `reply` after each write of the OSC-11 query (sync by default). */
function fakeIo(reply: string | undefined, options: { isTTY?: boolean; chunks?: readonly string[] } = {}) {
  const listeners = new Set<(chunk: string) => void>();
  const state = { writes: [] as string[], subscribes: 0, detaches: 0 };
  const io: TerminalBackgroundIo = {
    isTTY: options.isTTY ?? true,
    write: (data) => {
      state.writes.push(data);
      const parts = options.chunks ?? (reply !== undefined ? [reply] : []);
      for (const part of parts) {
        for (const listener of [...listeners]) listener(part);
      }
    },
    subscribe: (listener) => {
      state.subscribes += 1;
      listeners.add(listener);
      return () => {
        state.detaches += 1;
        listeners.delete(listener);
      };
    },
  };
  return { io, state, listeners };
}

describe("parseX11Color (OSC-11 payload forms)", () => {
  it("parses the common 16-bit xterm form rgb:RRRR/GGGG/BBBB", () => {
    expect(parseX11Color("rgb:0000/0000/0000")).toEqual({ r: 0, g: 0, b: 0 });
    expect(parseX11Color("rgb:ffff/ffff/ffff")).toEqual({ r: 1, g: 1, b: 1 });
  });
  it("scales each channel by its OWN digit width (X11 spec): rgb:ff/ff/ff is exactly white", () => {
    expect(parseX11Color("rgb:ff/ff/ff")).toEqual({ r: 1, g: 1, b: 1 });
    expect(parseX11Color("rgb:f/0/0")!.r).toBe(1);
  });
  it("parses rgba: (alpha ignored) and #-hex forms of 3/6/12 digits", () => {
    expect(parseX11Color("rgba:ffff/ffff/ffff/0000")).toEqual({ r: 1, g: 1, b: 1 });
    expect(parseX11Color("#fff")).toEqual({ r: 1, g: 1, b: 1 });
    expect(parseX11Color("#000000")).toEqual({ r: 0, g: 0, b: 0 });
    expect(parseX11Color("#ffffffffffff")).toEqual({ r: 1, g: 1, b: 1 });
  });
  it("rejects malformed specs instead of guessing", () => {
    expect(parseX11Color("rgb:zz/00/00")).toBeUndefined();
    expect(parseX11Color("rgb:00/00")).toBeUndefined();
    expect(parseX11Color("#ffff")).toBeUndefined(); // 4 digits — not divisible into 3 channels
    expect(parseX11Color("teal")).toBeUndefined();
    expect(parseX11Color("")).toBeUndefined();
  });
});

describe("parseOsc11Response + lumaOf", () => {
  it("finds an ST-terminated reply and computes luma (white=1, black=0)", () => {
    expect(parseOsc11Response("\x1b]11;rgb:ffff/ffff/ffff\x1b\\")?.luma).toBeCloseTo(1);
    expect(parseOsc11Response("\x1b]11;rgb:0000/0000/0000\x1b\\")?.luma).toBeCloseTo(0);
  });
  it("accepts the BEL terminator and leading noise before the reply", () => {
    expect(parseOsc11Response("junk\x1b]11;rgb:ffff/ffff/ffff\x07")?.luma).toBeCloseTo(1);
  });
  it("an INCOMPLETE reply (no terminator yet) keeps buffering — undefined", () => {
    expect(parseOsc11Response("\x1b]11;rgb:ffff/ff")).toBeUndefined();
    expect(parseOsc11Response("")).toBeUndefined();
  });
  it("green dominates luma (BT.709 weights)", () => {
    const green = lumaOf({ r: 0, g: 1, b: 0 });
    const blue = lumaOf({ r: 0, g: 0, b: 1 });
    expect(green).toBeGreaterThan(LIGHT_LUMA_THRESHOLD);
    expect(blue).toBeLessThan(LIGHT_LUMA_THRESHOLD);
  });
});

describe("backgroundFromColorFgBg", () => {
  it("classifies the LAST field as the background ANSI index", () => {
    expect(backgroundFromColorFgBg("15;0")).toBe("dark");
    expect(backgroundFromColorFgBg("0;15")).toBe("light");
    expect(backgroundFromColorFgBg("15;default;0")).toBe("dark");
  });
  it("dark half = 0-6 and 8 (bright black); light half = 7 and 9-15", () => {
    expect(backgroundFromColorFgBg("15;8")).toBe("dark");
    expect(backgroundFromColorFgBg("0;7")).toBe("light");
    expect(backgroundFromColorFgBg("0;9")).toBe("light");
  });
  it("non-numeric or out-of-range backgrounds are unknown, not guessed", () => {
    expect(backgroundFromColorFgBg("default")).toBeUndefined();
    expect(backgroundFromColorFgBg("15;default")).toBeUndefined();
    expect(backgroundFromColorFgBg("15;236")).toBeUndefined(); // 256-color index — palette unknown
    expect(backgroundFromColorFgBg(undefined)).toBeUndefined();
    expect(backgroundFromColorFgBg("")).toBeUndefined();
  });
});

describe("backgroundFromEnvOverride + terminalProfileKey", () => {
  it("OMEGA_TUI_BACKGROUND=light|dark wins (case-insensitive); junk is ignored", () => {
    expect(backgroundFromEnvOverride({ OMEGA_TUI_BACKGROUND: "light" })).toBe("light");
    expect(backgroundFromEnvOverride({ OMEGA_TUI_BACKGROUND: " DARK " })).toBe("dark");
    expect(backgroundFromEnvOverride({ OMEGA_TUI_BACKGROUND: "auto" })).toBeUndefined();
    expect(backgroundFromEnvOverride({})).toBeUndefined();
  });
  it("profile key: TERM_PROGRAM → TERM → the fixed unknown bucket", () => {
    expect(terminalProfileKey({ TERM_PROGRAM: "iTerm.app", TERM: "xterm-256color" })).toBe("iTerm.app");
    expect(terminalProfileKey({ TERM: "xterm-256color" })).toBe("xterm-256color");
    expect(terminalProfileKey({})).toBe("unknown-terminal");
  });
});

describe("queryTerminalBackground (injected io — no real tty)", () => {
  it("classifies a dark reply and a light reply by luma", async () => {
    const dark = fakeIo("\x1b]11;rgb:1c1c/1c1c/1c1c\x1b\\");
    await expect(queryTerminalBackground(dark.io, 50)).resolves.toMatchObject({ background: "dark" });
    const light = fakeIo("\x1b]11;rgb:fdfd/f6f6/e3e3\x07"); // solarized-light — BEL terminator
    await expect(queryTerminalBackground(light.io, 50)).resolves.toMatchObject({ background: "light" });
    expect(dark.state.writes).toEqual([OSC11_QUERY + DA1_QUERY]);
  });
  it("assembles a reply that arrives in chunks", async () => {
    const { io } = fakeIo(undefined, { chunks: ["\x1b]11;rgb:ffff/", "ffff/ffff", "\x1b\\"] });
    await expect(queryTerminalBackground(io, 50)).resolves.toMatchObject({ background: "light" });
  });
  it("times out to undefined on a silent terminal and DETACHES its listener", async () => {
    const silent = fakeIo(undefined);
    await expect(queryTerminalBackground(silent.io, 5)).resolves.toBeUndefined();
    expect(silent.state.detaches).toBe(1);
    expect(silent.listeners.size).toBe(0);
  });
  it("skips a non-tty io outright (no write, no subscribe)", async () => {
    const io = fakeIo("\x1b]11;rgb:ffff/ffff/ffff\x07", { isTTY: false });
    await expect(queryTerminalBackground(io.io, 5)).resolves.toBeUndefined();
    expect(io.state.writes).toHaveLength(0);
    expect(io.state.subscribes).toBe(0);
  });
  it("a write failure resolves undefined instead of throwing", async () => {
    const io: TerminalBackgroundIo = {
      isTTY: true,
      write: () => { throw new Error("EPIPE"); },
      subscribe: () => () => {},
    };
    await expect(queryTerminalBackground(io, 50)).resolves.toBeUndefined();
  });
  it("detaches after a successful reply too (no leaked listener for Ink to fight)", async () => {
    const ok = fakeIo("\x1b]11;rgb:0000/0000/0000\x1b\\");
    await queryTerminalBackground(ok.io, 50);
    expect(ok.state.detaches).toBe(1);
    expect(ok.listeners.size).toBe(0);
  });
});

describe("resolveTerminalBackground (the cascade)", () => {
  it("env override beats a live OSC-11 measurement", async () => {
    const { io, state } = fakeIo("\x1b]11;rgb:0000/0000/0000\x1b\\"); // terminal says dark
    const resolved = await resolveTerminalBackground({ env: { OMEGA_TUI_BACKGROUND: "light" }, io });
    expect(resolved).toEqual({ background: "light", source: "env" });
    expect(state.writes).toHaveLength(0); // the round-trip is never spent
  });
  it("OSC-11 measurement beats COLORFGBG", async () => {
    const { io } = fakeIo("\x1b]11;rgb:ffff/ffff/ffff\x1b\\"); // measured light
    const resolved = await resolveTerminalBackground({ env: { COLORFGBG: "15;0" }, io }); // env claims dark
    expect(resolved.background).toBe("light");
    expect(resolved.source).toBe("osc11");
    expect(resolved.luma).toBeCloseTo(1);
  });
  it("COLORFGBG fallback when the query times out; persisted profile after that; dark default last", async () => {
    const silent = fakeIo(undefined);
    await expect(
      resolveTerminalBackground({ env: { COLORFGBG: "0;15" }, io: silent.io, timeoutMs: 5 }),
    ).resolves.toEqual({ background: "light", source: "colorfgbg" });
    await expect(
      resolveTerminalBackground({
        env: { TERM_PROGRAM: "iTerm.app" },
        profiles: { "iTerm.app": "light" },
      }),
    ).resolves.toEqual({ background: "light", source: "profile" });
    await expect(resolveTerminalBackground({ env: {} })).resolves.toEqual({ background: "dark", source: "default" });
  });
  it("a persisted profile for a DIFFERENT terminal never applies", async () => {
    await expect(
      resolveTerminalBackground({ env: { TERM_PROGRAM: "WezTerm" }, profiles: { "iTerm.app": "light" } }),
    ).resolves.toEqual({ background: "dark", source: "default" });
  });
});

describe("persistTerminalBackgroundProfile (W1-06 store contract)", () => {
  function memoryProfileStore(initial: Record<string, TerminalBackground> = {}, saveOk = true) {
    let backgrounds: Readonly<Record<string, TerminalBackground>> = initial;
    const saves: unknown[] = [];
    return {
      saves,
      current: () => backgrounds,
      load: () => ({ backgrounds }),
      save: (prefs: { readonly backgrounds: Readonly<Record<string, TerminalBackground>> }) => {
        saves.push(prefs);
        if (!saveOk) return false;
        backgrounds = prefs.backgrounds;
        return true;
      },
    };
  }

  it("merges into the existing map — other profiles' entries survive the whole-map save", () => {
    const store = memoryProfileStore({ "iTerm.app": "dark" });
    expect(persistTerminalBackgroundProfile(store, "vscode", "light")).toBe(true);
    expect(store.current()).toEqual({ "iTerm.app": "dark", vscode: "light" });
  });
  it("skips the write when the stored value already matches (still reports true)", () => {
    const store = memoryProfileStore({ vscode: "light" });
    expect(persistTerminalBackgroundProfile(store, "vscode", "light")).toBe(true);
    expect(store.saves).toHaveLength(0);
  });
  it("returns the store's save boolean — a failed write is reported, never masked", () => {
    const store = memoryProfileStore({}, false);
    expect(persistTerminalBackgroundProfile(store, "vscode", "dark")).toBe(false);
  });
});

describe("`auto` theme resolves truthfully from the registered background (W2-11)", () => {
  afterEach(() => setAutoThemeBackground(undefined));

  it("light background → the light palette; dark → the default palette; undetected → the neutral palette (X02)", () => {
    expect(resolveTuiTheme("auto")).toBe(neutralTuiTheme); // nothing registered yet
    setAutoThemeBackground("light");
    expect(resolveTuiTheme("auto")).toBe(lightTuiTheme);
    expect(detectedAutoThemeBackground()).toBe("light");
    setAutoThemeBackground("dark");
    expect(resolveTuiTheme("auto")).toBe(defaultTuiTheme);
  });
  it("only `auto` changes palette with the detection — an explicit pick keeps its hues and loses only a fill drawn for the other ground", () => {
    setAutoThemeBackground("light");
    expect(resolveTuiTheme("dark").accent).toBe(defaultTuiTheme.accent);
    expect(resolveTuiTheme("dark").muted).toBe(defaultTuiTheme.muted);
    expect(resolveTuiTheme("dark").panel).toBeUndefined();
    expect(resolveTuiTheme("color")).toBe(resolveTuiTheme("dark"));
    expect(resolveTuiTheme("light")).toBe(lightTuiTheme);
  });
});

describe("X12 — the DA1 sentinel bounds the OSC-11 query (ROB-07)", () => {
  const DA1_REPLY = "\x1b[?62;22c";
  const WHITE = "\x1b]11;rgb:ffff/ffff/ffff\x1b\\";

  it("sends OSC 11 followed by DA1 in one write", async () => {
    const { io, state } = fakeIo(WHITE + DA1_REPLY);
    await queryTerminalBackground(io, 10_000);
    expect(DA1_QUERY).toBe("\x1b[c");
    expect(state.writes).toEqual([OSC11_QUERY + DA1_QUERY]);
  });
  it("a terminal that answers DA1 but not OSC 11 settles at once with nothing measured, not at the timeout", async () => {
    const { io, state } = fakeIo(DA1_REPLY);
    const started = Date.now();
    await expect(queryTerminalBackground(io, 10_000)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(state.detaches).toBe(1);
  });
  it("OSC 11 then DA1 settles on the DA1 reply with the measurement, in one chunk or split anywhere", async () => {
    const whole = fakeIo(WHITE + DA1_REPLY);
    const started = Date.now();
    await expect(queryTerminalBackground(whole.io, 10_000)).resolves.toMatchObject({ background: "light" });
    expect(Date.now() - started).toBeLessThan(1_000);
    const split = fakeIo(undefined, { chunks: ["\x1b]11;rgb:0000/", "0000/0000\x07\x1b[?", "62;22", "c"] });
    await expect(queryTerminalBackground(split.io, 10_000)).resolves.toMatchObject({ background: "dark" });
    expect(split.listeners.size).toBe(0);
  });
  it("on the timeout, an OSC 11 answer already received is kept (the DA1 reply was slower)", async () => {
    const { io } = fakeIo(WHITE);
    await expect(queryTerminalBackground(io, 20)).resolves.toMatchObject({ background: "light" });
  });
  it("findDa1Response finds a complete DA1 reply and nothing else", () => {
    expect(findDa1Response(`${WHITE}${DA1_REPLY}`)).toBe(WHITE.length);
    expect(findDa1Response("\x1b[?1;2c")).toBe(0);
    expect(findDa1Response("\x1b[?62;22")).toBe(-1); // not complete yet
    expect(findDa1Response("\x1b[c")).toBe(-1); // the query, not a reply
  });
});

describe("X02 — the launch spends the OSC-11 round trip on a fresh install (ROB-01, PAR-10)", () => {
  const tty = { env: {}, isTTY: true } as const;

  it("a fresh install (no saved theme) queries the terminal, as do `auto` and every colour theme", () => {
    expect(shouldQueryTerminalBackground({ ...tty, theme: undefined })).toBe(true);
    for (const theme of ["auto", "color", "dark", "light", "forge", "nebula", "matrix", "ice"]) {
      expect(shouldQueryTerminalBackground({ ...tty, theme }), theme).toBe(true);
    }
  });
  it("plain, NO_COLOR and a non-terminal never query", () => {
    expect(shouldQueryTerminalBackground({ ...tty, theme: "plain" })).toBe(false);
    expect(shouldQueryTerminalBackground({ theme: undefined, env: { NO_COLOR: "1" }, isTTY: true })).toBe(false);
    expect(shouldQueryTerminalBackground({ theme: undefined, env: { NO_COLOR: "" }, isTTY: true })).toBe(true); // empty = unset (no-color.org)
    expect(shouldQueryTerminalBackground({ theme: undefined, env: {}, isTTY: false })).toBe(false);
  });
  it("nothing detected registers no background (`auto` then opens on the neutral palette); any real source registers its answer", () => {
    expect(registeredTerminalBackground({ background: "dark", source: "default" })).toBeUndefined();
    expect(registeredTerminalBackground({ background: "light", source: "osc11", luma: 1 })).toBe("light");
    expect(registeredTerminalBackground({ background: "dark", source: "env" })).toBe("dark");
    expect(registeredTerminalBackground({ background: "light", source: "colorfgbg" })).toBe("light");
    expect(registeredTerminalBackground({ background: "dark", source: "profile" })).toBe("dark");
  });
});

describe("TERM=dumb or a stream that is not a terminal never asks and never waits", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the gate says no for TERM=dumb (Emacs `M-x shell`, for example), whatever the theme", () => {
    for (const theme of [undefined, "auto", "color", "light", "forge"]) {
      expect(shouldQueryTerminalBackground({ theme, env: { TERM: "dumb" }, isTTY: true }), String(theme)).toBe(false);
    }
    expect(shouldQueryTerminalBackground({ theme: undefined, env: { TERM: " DUMB " }, isTTY: true })).toBe(false);
    // Control: a real terminal type still asks, and so do the VT types a Linux serial console's getty sets.
    expect(shouldQueryTerminalBackground({ theme: undefined, env: { TERM: "xterm-256color" }, isTTY: true })).toBe(true);
    expect(shouldQueryTerminalBackground({ theme: undefined, env: { TERM: "vt220" }, isTTY: true })).toBe(true);
    expect(shouldQueryTerminalBackground({ theme: undefined, env: { TERM: "vt102" }, isTTY: true })).toBe(true);
    expect(shouldQueryTerminalBackground({ theme: undefined, env: { TERM: "dumb-ish" }, isTTY: true })).toBe(true);
  });

  /** A Node stdin/stdout pair as the launch sees it; every write to stdout is recorded. */
  function launchStreams(stdinTTY: boolean, stdoutTTY: boolean) {
    const writes: string[] = [];
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: stdinTTY, isRaw: false, setRawMode: () => stdin, pause: () => stdin,
    });
    const stdout = { isTTY: stdoutTTY, write: (data: string) => { writes.push(data); return true; } };
    return { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream, writes };
  }

  /** The launch's detection as entry.tsx's OSC-11 block runs it (a fresh install: no saved theme). */
  function launchDetection(env: NodeJS.ProcessEnv, streams: ReturnType<typeof launchStreams>) {
    const wantsOsc11 = shouldQueryTerminalBackground({
      theme: undefined,
      env,
      isTTY: streams.stdin.isTTY === true && streams.stdout.isTTY === true,
    });
    return resolveTerminalBackground({
      env,
      ...(wantsOsc11 ? { io: nodeTerminalBackgroundIo(streams.stdin, streams.stdout) } : {}),
    });
  }

  /** Whether `pending` settles on microtasks alone, with the clock frozen (no 300 ms bound spent). */
  async function settlesWithoutTheClock(pending: Promise<unknown>): Promise<boolean> {
    let settled = false;
    void pending.then(() => { settled = true; });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    return settled;
  }

  it.each([
    ["TERM=dumb on a terminal", { TERM: "dumb" }, true, true],
    ["a stdout that is not a terminal", { TERM: "xterm-256color" }, true, false],
    ["a stdin that is not a terminal", { TERM: "xterm-256color" }, false, true],
  ])("%s: no OSC 11, no DA1 written, and the launch goes on without the timeout", async (_label, env, stdinTTY, stdoutTTY) => {
    vi.useFakeTimers();
    const streams = launchStreams(stdinTTY, stdoutTTY);
    const pending = launchDetection(env as NodeJS.ProcessEnv, streams);
    expect(await settlesWithoutTheClock(pending), "settled with the clock frozen").toBe(true);
    expect(streams.writes.join("")).not.toContain("\x1b]11;?");
    expect(streams.writes.join("")).not.toContain(DA1_QUERY);
    expect(streams.writes).toEqual([]);
    await expect(pending).resolves.toEqual({ background: "dark", source: "default" });
  });

  it("control: a real terminal (TERM=xterm-256color, both streams ttys) still asks, and waits for the answer or the bound", async () => {
    vi.useFakeTimers();
    const streams = launchStreams(true, true);
    const pending = launchDetection({ TERM: "xterm-256color" }, streams);
    expect(streams.writes).toEqual([OSC11_QUERY + DA1_QUERY]);
    expect(await settlesWithoutTheClock(pending), "a silent terminal is waited for").toBe(false);
    await vi.advanceTimersByTimeAsync(OSC11_DEFAULT_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ background: "dark", source: "default" });
  });
});

describe("ruling 272 — an explicitly chosen theme wins whether or not detection answers", () => {
  afterEach(() => {
    vi.useRealTimers();
    setAutoThemeBackground(undefined);
  });

  /** entry.tsx's OSC-11 block on a tty, for a saved `theme`: the gate, the cascade, then the registration. */
  async function launchRegisters(
    env: NodeJS.ProcessEnv,
    theme: string | undefined,
    terminal: string | undefined,
    profiles?: Readonly<Record<string, TerminalBackground>>,
  ) {
    vi.useFakeTimers();
    const writes: string[] = [];
    const stdin = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false, setRawMode: () => stdin, pause: () => stdin });
    const stdout = {
      isTTY: true,
      write: (data: string) => {
        writes.push(data);
        // The terminal's reply, if it has one: OSC 11 with its colour, then DA1. None: it answers nothing.
        if (terminal !== undefined) queueMicrotask(() => stdin.emit("data", `${terminal}\x1b[?62;22c`));
        return true;
      },
    };
    const wantsOsc11 = shouldQueryTerminalBackground({ theme, env, isTTY: true });
    const pending = resolveTerminalBackground({
      env,
      ...(profiles !== undefined ? { profiles } : {}),
      ...(wantsOsc11 ? { io: nodeTerminalBackgroundIo(stdin as unknown as NodeJS.ReadStream, stdout as unknown as NodeJS.WriteStream) } : {}),
    });
    await vi.advanceTimersByTimeAsync(OSC11_DEFAULT_TIMEOUT_MS);
    const resolved = await pending;
    setAutoThemeBackground(registeredTerminalBackground(resolved));
    return { resolved, writes };
  }

  it.each([
    ["a terminal that answers nothing", { TERM: "xterm-256color" }, 1],
    ["TERM=dumb, which is never asked", { TERM: "dumb" }, 0],
  ])("%s: nothing is registered, and a saved dark, light or forge theme is drawn in full, card fill included", async (_label, env, queries) => {
    for (const [saved, palette, fill] of [["dark", defaultTuiTheme, "#171717"], ["color", defaultTuiTheme, "#171717"], ["light", lightTuiTheme, "#f7f7f7"],
      ["forge", forgeTuiTheme, "#1a1612"]] as const) { // forge: its dark version unless the background is known to be light
      const { resolved, writes } = await launchRegisters(env as NodeJS.ProcessEnv, saved, undefined);
      expect(writes.filter((w) => w.includes(OSC11_QUERY)), saved).toHaveLength(queries);
      expect(resolved.source, saved).toBe("default");
      expect(detectedAutoThemeBackground(), saved).toBeUndefined();
      expect(resolveTuiTheme(saved), saved).toBe(palette); // was the panel-less copy
      expect(resolveTuiTheme(saved).panel, saved).toBe(fill);
    }
  });
  it("control: with no theme chosen and no answer, `auto` keeps the neutral fallback, with no fill", async () => {
    for (const env of [{ TERM: "xterm-256color" }, { TERM: "dumb" }]) {
      await launchRegisters(env as NodeJS.ProcessEnv, undefined, undefined);
      expect(resolveTuiTheme("auto"), env.TERM).toBe(neutralTuiTheme);
      expect(resolveTuiTheme("auto").panel, env.TERM).toBeUndefined();
    }
  });
  it("control: with no theme chosen, a light or dark answer chooses the palette, as before", async () => {
    await launchRegisters({ TERM: "xterm-256color" }, undefined, "\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
    expect(resolveTuiTheme("auto")).toBe(lightTuiTheme);
    await launchRegisters({ TERM: "xterm-256color" }, undefined, "\x1b]11;rgb:0000/0000/0000\x1b\\");
    expect(resolveTuiTheme("auto")).toBe(defaultTuiTheme);
  });
  // The docs say "drawn in full when nothing says which background the terminal has", not "when the terminal does not
  // answer": COLORFGBG, an earlier measurement for this terminal and OMEGA_TUI_BACKGROUND still name the background.
  it.each([
    ["COLORFGBG", { TERM: "xterm-256color", COLORFGBG: "0;15" }, undefined, 1, "colorfgbg"],
    ["an earlier measurement for this terminal", { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }, { Apple_Terminal: "light" }, 1, "profile"],
    ["OMEGA_TUI_BACKGROUND", { TERM: "xterm-256color", OMEGA_TUI_BACKGROUND: "light" }, undefined, 0, "env"],
  ] as const)("the terminal answers nothing, but %s says light: a chosen dark theme leaves out its fill, and forge is forge-light", async (
    _label, env, profiles, queries, source,
  ) => {
    const { resolved, writes } = await launchRegisters(env, "dark", undefined, profiles);
    expect(writes.filter((w) => w.includes(OSC11_QUERY))).toHaveLength(queries);
    expect(resolved).toEqual({ background: "light", source });
    expect(detectedAutoThemeBackground()).toBe("light");
    const { panel: _fill, ...darkHues } = defaultTuiTheme;
    expect(resolveTuiTheme("dark")).toStrictEqual(darkHues); // its hues, no fill: a dark fill would hide the dark text
    expect(resolveTuiTheme("nebula").panel).toBeUndefined();
    expect(resolveTuiTheme("forge")).toBe(forgeLightTuiTheme); // detection still switches forge
    expect(resolveTuiTheme("light")).toBe(lightTuiTheme); // a theme drawn for this ground is drawn in full
  });
  it("the terminal answers nothing, but COLORFGBG says dark: a chosen light theme leaves out its fill, and forge is the dark forge in full", async () => {
    const { resolved } = await launchRegisters({ TERM: "xterm-256color", COLORFGBG: "15;0" }, "light", undefined);
    expect(resolved).toEqual({ background: "dark", source: "colorfgbg" });
    const { panel: _fill, ...lightHues } = lightTuiTheme;
    expect(resolveTuiTheme("light")).toStrictEqual(lightHues);
    expect(resolveTuiTheme("forge")).toBe(forgeTuiTheme);
    expect(resolveTuiTheme("dark")).toBe(defaultTuiTheme);
  });
  it("NO_COLOR still never asks, whatever theme is saved (the App then opens plain)", async () => {
    const { writes } = await launchRegisters({ TERM: "xterm-256color", NO_COLOR: "1" }, "dark", "\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
    expect(writes).toEqual([]);
  });
});

describe("nodeTerminalBackgroundIo (adapter surface)", () => {
  it("reports non-tty streams honestly so the query is skipped", () => {
    const stdin = { isTTY: false } as unknown as NodeJS.ReadStream;
    const stdout = { isTTY: false, write: () => true } as unknown as NodeJS.WriteStream;
    expect(nodeTerminalBackgroundIo(stdin, stdout).isTTY).toBe(false);
  });

  // A slow launch: the terminal answers after the bounded wait, before Ink has taken stdin. Back in
  // cooked mode the tty itself would echo that answer (`^[]11;rgb:...`) onto the screen, so the query
  // leaves stdin raw and paused; Ink takes it raw, its input guard drops the late answer, and the
  // TUI's exit path restores the mode.
  const ttyStdin = (isRaw: boolean) => {
    const modes: boolean[] = [];
    let paused = false;
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true, isRaw,
      setRawMode(mode: boolean) { modes.push(mode); stdin.isRaw = mode; return stdin; },
      pause() { paused = true; return stdin; },
    });
    return { stdin, modes, paused: () => paused };
  };
  const ttyStdout = { isTTY: true, write: () => true } as unknown as NodeJS.WriteStream;

  it("leaves a cooked stdin raw and paused when the query ends, so a late answer is never echoed", () => {
    const tty = ttyStdin(false);
    const detach = nodeTerminalBackgroundIo(tty.stdin as unknown as NodeJS.ReadStream, ttyStdout).subscribe(() => {});
    detach();
    expect(tty.modes).toEqual([true]);
    expect(tty.stdin.isRaw).toBe(true);
    expect(tty.paused()).toBe(true);
    expect(tty.stdin.listenerCount("data")).toBe(0);
  });

  it("does not touch the mode of a stdin that was already raw", () => {
    const tty = ttyStdin(true);
    const detach = nodeTerminalBackgroundIo(tty.stdin as unknown as NodeJS.ReadStream, ttyStdout).subscribe(() => {});
    detach();
    expect(tty.modes).toEqual([]);
    expect(tty.stdin.isRaw).toBe(true);
    expect(tty.stdin.listenerCount("data")).toBe(0);
  });
});

describe("typing during the background query reaches the chat, as text only", () => {
  const DA1_REPLY = "\x1b[?62;22c";
  const WHITE = "\x1b]11;rgb:ffff/ffff/ffff\x1b\\";
  /** A fake io that records what the query hands back for Ink. */
  function unreadIo(chunks: readonly string[]) {
    const base = fakeIo(undefined, { chunks });
    const unread: string[] = [];
    const io: TerminalBackgroundIo = { ...base.io, unread: (text) => { unread.push(text); } };
    return { io, unread };
  }

  it("hands back what was typed before, between and after the replies, without the replies", async () => {
    const { io, unread } = unreadIo(["fix the", " tests", WHITE, "!", DA1_REPLY]);
    await expect(queryTerminalBackground(io, 10_000)).resolves.toMatchObject({ background: "light" });
    expect(unread).toEqual(["fix the tests!"]);
  });

  it("hands back nothing when only the replies arrived", async () => {
    const { io, unread } = unreadIo([WHITE + DA1_REPLY]);
    await queryTerminalBackground(io, 10_000);
    expect(unread).toEqual([]);
  });

  it("never hands back keys: line breaks, arrows, Esc and control bytes are dropped, so typeahead cannot answer a card", () => {
    expect(typeaheadFromQueryBuffer("ok\r")).toBe("ok");
    expect(typeaheadFromQueryBuffer("a\nb\tc")).toBe("abc");
    expect(typeaheadFromQueryBuffer("\x1b[A\r")).toBe("");
    expect(typeaheadFromQueryBuffer("\x1b")).toBe("");
    expect(typeaheadFromQueryBuffer("x\x03y\x7f")).toBe("xy");
    expect(typeaheadFromQueryBuffer(`${WHITE}hi${DA1_REPLY}`)).toBe("hi");
  });

  it("drops an unfinished reply cut off by the timeout", async () => {
    expect(typeaheadFromQueryBuffer("go\x1b]11;rgb:ffff/ff")).toBe("go");
    expect(typeaheadFromQueryBuffer("go\x1b[?62;2")).toBe("go");
    const { io, unread } = unreadIo(["go", "\x1b]11;rgb:ffff/ff"]);
    await queryTerminalBackground(io, 20);
    expect(unread).toEqual(["go"]);
  });

  it("keeps UTF-8 bytes, which the node adapter reads as latin1, unchanged", () => {
    const latin1 = Buffer.from("é 漢字 🙂", "utf8").toString("latin1");
    expect(Buffer.from(typeaheadFromQueryBuffer(latin1), "latin1").toString("utf8")).toBe("é 漢字 🙂");
  });

  it("on a real stream, the typed bytes are read back first through 'readable', as Ink reads", async () => {
    const stream = Object.assign(new PassThrough(), { isTTY: true, isRaw: true, setRawMode() { return stream; } });
    const io = nodeTerminalBackgroundIo(stream as unknown as NodeJS.ReadStream, { isTTY: true, write: () => true } as unknown as NodeJS.WriteStream);
    const seen: string[] = [];
    const detach = io.subscribe((chunk) => { seen.push(chunk); });
    stream.write(Buffer.from("fix é", "utf8"));
    await new Promise((resolve) => setImmediate(resolve));
    detach();
    io.unread?.(typeaheadFromQueryBuffer(seen.join("")));
    stream.write("later");
    const read = await new Promise<string>((resolve) => {
      stream.once("readable", () => {
        let out = "";
        let chunk: Buffer | null;
        while ((chunk = stream.read() as Buffer | null) !== null) out += chunk.toString("utf8");
        resolve(out);
      });
    });
    expect(read).toBe("fix élater");
  });

  it("the node adapter puts the typed bytes back on stdin for Ink to read", () => {
    const pushed: Buffer[] = [];
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true, isRaw: true,
      setRawMode() { return stdin; },
      pause() { return stdin; },
      unshift(chunk: Buffer) { pushed.push(chunk); },
    });
    const io = nodeTerminalBackgroundIo(stdin as unknown as NodeJS.ReadStream, { isTTY: true, write: () => true } as unknown as NodeJS.WriteStream);
    io.unread?.(Buffer.from("é", "utf8").toString("latin1"));
    expect(pushed.map((b) => b.toString("utf8"))).toEqual(["é"]);
  });
});
