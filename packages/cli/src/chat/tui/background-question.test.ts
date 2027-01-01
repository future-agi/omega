import { createInputParser } from "../../../node_modules/ink/build/input-parser.js";
import { describe, expect, it } from "vitest";
import {
  askBackground,
  askedBackground,
  type BackgroundQuestionIo,
  ordinaryStartAsks,
  onBackgroundChange,
  reprobeAskedBackground,
  reprobeTerminalBackgroundOnFocus,
} from "./background-question.js";
import { answerFor } from "./drawn-colour-depth.js";
import {
  DA1_QUERY,
  OSC11_QUERY,
  registerAutoThemeBackgroundApplier,
  resetFocusReprobeState,
} from "./terminal-background.js";
import { createTerminalInputGuard } from "./terminal-input-guard.js";

const ESC = "\x1b";
const WHITE = `${ESC}]11;rgb:ffff/ffff/ffff${ESC}\\`;
const GREY = `${ESC}]11;rgb:2828/2c2c/3434\x07`;
const DA1 = `${ESC}[?62;22c`;

/** A terminal and a person at one keyboard stream: first this module reads it, then Ink's parser and the input guard. */
function terminal(now: () => number = Date.now) {
  const writes: string[] = [];
  let early: ((chunk: string) => void) | undefined;
  let left = "";
  const ends: string[] = [];
  const io: BackgroundQuestionIo = {
    leave: () => void ends.push("left"),
    interrupt: () => void ends.push("interrupted"),
    isTTY: true,
    write: (data) => void writes.push(data),
    subscribe: (listener) => {
      early = listener;
      return () => (early = undefined);
    },
    giveBack: (text) => (left = text),
  };
  const question = askBackground(io, now);
  const parser = createInputParser();
  let reached = "";
  const guard = () =>
    createTerminalInputGuard({ exitWindowMs: 1, onExit: () => {}, now, replies: question.replies });
  let current = guard();
  const events = (list: readonly string[]) => {
    for (const event of list) {
      const kept = current.filter(event);
      if (typeof kept === "string") reached += kept;
    }
  };
  return {
    question,
    writes,
    ends,
    /** One read of the stream. What is unfinished in it Ink gives out at once, as here. */
    come(chunk: string) {
      if (early !== undefined) return early(chunk);
      events(parser.push(chunk));
      const pending = parser.flushPendingEscape();
      if (pending !== undefined) events([pending]);
    },
    handOver() {
      question.handOver();
      const text = left;
      left = "";
      if (text.length > 0) this.come(text);
    },
    /** The next screen brings its own guard. */
    nextScreen: () => (current = guard()),
    reached: () => reached,
  };
}

describe("the question of an ordinary start", () => {
  it("asks for the colour and for DA1 in one write, and is the question of this start", () => {
    const { question, writes } = terminal();
    expect(writes).toEqual([OSC11_QUERY + DA1_QUERY]);
    expect(askedBackground()).toBe(question);
    expect(question.answer()).toBeUndefined();
  });

  it("knows an answer that came before the first screen, and leaves what was typed around it", () => {
    const t = terminal();
    t.come(`fix ${WHITE}${DA1}the test${ESC}[A\r`);
    expect(t.question.answer()).toMatchObject({ background: "light", colour: "#ffffff" });
    t.handOver();
    expect(t.reached()).toBe(`fix the test${ESC}[A\r`);
  });

  // The hand-over can fall anywhere, and so can the end of a read.
  const stream = `a${GREY}${DA1}b`;
  it("takes an answer cut at any place by the hand-over, and nothing of it is typed", () => {
    for (let at = 0; at <= stream.length; at += 1) {
      const t = terminal();
      t.come(stream.slice(0, at));
      t.handOver();
      t.come(stream.slice(at));
      expect(t.question.answer(), `cut at ${at}`).toMatchObject({
        background: "dark",
        colour: "#282c34",
      });
      expect(t.reached().replaceAll(ESC, ""), `cut at ${at}`).toBe("ab"); // ESC alone is a key: it goes on
    }
  });

  it("takes an answer that comes byte by byte, before, across and after the hand-over, with either end", () => {
    for (const answer of [
      WHITE,
      GREY,
      `${ESC}]11;rgba:ffff/ffff/ffff/ffff${ESC}\\`,
      `${ESC}]11;#FFFFFF\x9c`,
    ]) {
      for (const at of [0, 3, 9, answer.length, answer.length + 4]) {
        const t = terminal();
        [...`${answer}${DA1}hi`].forEach((byte, index) => {
          if (index === at) t.handOver();
          t.come(byte);
        });
        expect(t.question.answer(), JSON.stringify([answer, at])).toBeDefined();
        expect(t.reached().replaceAll(ESC, ""), JSON.stringify([answer, at])).toBe("hi");
      }
    }
  });

  it("goes on when the screen changes in the middle of an answer", () => {
    const t = terminal();
    t.handOver();
    t.come(WHITE.slice(0, 12));
    t.nextScreen();
    t.come(WHITE.slice(12) + DA1);
    expect(t.question.answer()).toMatchObject({ background: "light" });
    expect(t.reached()).toBe("");
  });

  it("tells the screen that is up about an answer, once", () => {
    const t = terminal();
    let told = 0;
    const stop = t.question.onAnswer(() => (told += 1));
    t.handOver();
    t.come(WHITE);
    t.come(GREY);
    expect(told).toBe(1);
    expect(t.question.answer()).toMatchObject({ background: "light" });
    stop();
  });

  it("takes an answer that comes after 45 seconds and much typing", () => {
    let time = 0;
    const t = terminal(() => time);
    t.handOver();
    t.come("hello");
    time = 45_000;
    t.come(WHITE + DA1);
    expect(t.question.answer()).toBeDefined();
    expect(t.reached()).toBe("hello");
  });

  it("keeps every key of a person while a terminal says nothing", () => {
    const t = terminal();
    t.handOver();
    const typed = [
      "11",
      ";",
      "[",
      "?",
      "c",
      "rgb:",
      "\r",
      `${ESC}[A`,
      `${ESC}[1;5C`,
      `${ESC}b`,
      "]11;x",
      "ü",
      "\x03",
    ];
    for (const key of typed) t.come(key);
    expect(t.reached()).toBe(typed.join(""));
  });

  it("gives on what was typed behind Esc or Alt+] when it was no answer", () => {
    const t = terminal();
    t.handOver();
    for (const key of [ESC, "[", "x", ESC, "[", "?", "3", "y", `${ESC}]`, "1", "a", `${ESC}[`, "A"])
      t.come(key);
    expect(t.reached()).toBe(`${ESC}[x${ESC}[?3y1a${ESC}[A`);
  });

  it("does not swallow keys behind an answer that broke off", () => {
    const t = terminal();
    t.handOver();
    t.come(WHITE.slice(0, 14));
    t.come("\r");
    t.come("hello");
    expect(t.reached()).toBe("\rhello");
    expect(t.question.answer()).toBeUndefined();
  });

  it("ends the program at Ctrl-C while the chat is still loading, and leaves the terminal as it was", () => {
    const t = terminal();
    t.come("hi");
    expect(t.ends).toEqual([]);
    t.come("\x03");
    expect(t.ends).toEqual(["left", "interrupted"]);
  });

  it("is out until the closing answer has come, also when the colour is known", () => {
    const t = terminal();
    expect(t.question.isOut()).toBe(true);
    t.come(WHITE);
    expect(t.question.isOut()).toBe(true);
    t.come(DA1);
    expect(t.question.isOut()).toBe(false);
  });

  it("leaves the terminal as it was as soon as all is said, and keeps what was typed for the first screen", () => {
    const t = terminal();
    t.come(`h${WHITE}`);
    expect(t.ends).toEqual([]);
    t.come(`${DA1}i`);
    expect(t.ends).toEqual(["left"]);
    t.handOver();
    expect(t.reached()).toBe("hi");
    expect(t.question.answer()).toMatchObject({ background: "light" });
  });

  it("puts the terminal back when the start never came to its screen, and only then", () => {
    const never = terminal();
    never.question.giveUp();
    expect(never.ends).toEqual(["left"]);
    const shown = terminal();
    shown.handOver();
    shown.question.giveUp();
    expect(shown.ends).toEqual([]);
  });

  it("is over once the terminal has said both: text of the same form is text again", () => {
    let time = 0;
    const t = terminal(() => time);
    t.handOver();
    t.come(WHITE + DA1);
    t.come("x");
    time = 4_000;
    t.come(`${ESC}]`);
    t.come("11;x");
    expect(t.reached()).toBe(`x${ESC}]11;x`);
  });
});

describe("which theme is drawn by the answer", () => {
  it("every one that somebody chose; the default one only where the window has taken its ground (own-ground.test.ts)", () => {
    const t = terminal();
    expect(answerFor("dark", () => "ansi16")).toBeUndefined(); // nothing said yet
    t.come(WHITE + DA1);
    for (const depth of ["truecolor", "ansi256"] as const)
      expect(
        [undefined, "auto", "dark"].map((theme) => answerFor(theme, () => depth)?.background),
      ).toEqual([undefined, undefined, "light"]);
    expect(answerFor("dark", () => "ansi16")).toMatchObject({ background: "light" });
    expect(answerFor("auto", () => "ansi16")).toBeUndefined();
    expect(answerFor(undefined, () => "ansi16")).toBeUndefined();
  });
});

describe("whether an ordinary start asks", () => {
  const start = {
    theme: undefined,
    env: { TERM: "xterm-256color" },
    isTTY: true,
    platform: "darwin",
  } as const;
  it("asks on a terminal, whatever theme with colours is chosen", () => {
    expect(ordinaryStartAsks(start)).toBe(true);
    expect(ordinaryStartAsks({ ...start, theme: "nebula" })).toBe(true);
  });
  it("does not ask where the answer changes nothing or the question can show", () => {
    expect(ordinaryStartAsks({ ...start, isTTY: false })).toBe(false);
    expect(ordinaryStartAsks({ ...start, theme: "plain" })).toBe(false);
    expect(ordinaryStartAsks({ ...start, platform: "win32" })).toBe(false);
    for (const env of [
      { TERM: "dumb" },
      { TERM: "linux" },
      { TERM: "eterm-color" },
      { TERM: "xterm", NO_COLOR: "1" },
      { TERM: "xterm", OMEGA_TUI_BACKGROUND: "light" },
    ])
      expect(ordinaryStartAsks({ ...start, env }), JSON.stringify(env)).toBe(false);
  });
});

describe("live focus-in OSC-11 re-probe through BackgroundQuestion.replies", () => {
  it("hot-updates background from dark to light on focus-in without leaking escape replies into input", () => {
    resetFocusReprobeState();
    let clock = 1_000;
    const writes: string[] = [];
    const question = askBackground(
      {
        isTTY: true,
        write: (data) => writes.push(data),
        subscribe: () => () => undefined,
      },
      () => clock,
      { colour: true, widths: false },
    );
    question.handOver();

    // Initial startup answer: dark background.
    expect(question.replies.filter("\x1b]11;rgb:1010/1010/1010\x07\x1b[?62;c")).toBeUndefined();
    expect(question.answer()?.background).toBe("dark");

    // Simulate OS Light mode switch + terminal focus-in after debounce window.
    const updates: string[] = [];
    const applied: string[] = [];
    const off = onBackgroundChange((m) => updates.push(m.background));
    registerAutoThemeBackgroundApplier((bg) => applied.push(bg));
    try {
      clock += 3_000;
      const result = reprobeTerminalBackgroundOnFocus({
        theme: "auto",
        env: { TERM: "xterm-256color" },
        isTTY: true,
        platform: "darwin",
        now: () => clock,
      });
      expect(result).toEqual({ triggered: true, reason: "probed" });
      expect(writes.at(-1)).toBe("\x1b]11;?\x07\x1b[c");

      // Reply arrives in chunks through Ink's key filter — zero bytes leak into composer!
      expect(question.replies.filter("\x1b]11;rgb:f8f8/")).toBeUndefined();
      expect(question.replies.filter("f8f8/f8f8\x07")).toBeUndefined();
      expect(question.replies.filter("\x1b[?62;c")).toBeUndefined();
      // Ordinary user keystroke right after still passes through untouched.
      expect(question.replies.filter("h")).toBe("h");

      expect(question.answer()?.background).toBe("light");
      expect(updates).toEqual(["light"]);
      expect(applied).toEqual(["light"]);
      expect(reprobeAskedBackground()).toBe(true);
    } finally {
      off();
      registerAutoThemeBackgroundApplier(undefined);
      resetFocusReprobeState();
    }
  });
});
