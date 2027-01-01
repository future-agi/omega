import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInputParser } from "../../../node_modules/ink/build/input-parser.js";
import { OutputMaskStream } from "../../output-mask-stream.js";
import { cellWidth } from "../cell-width.js";
import { askBackground, type BackgroundQuestionIo } from "./background-question.js";
import {
  type AskTmux,
  askForPictures,
  cellsOf,
  colourOf,
  createPictureHand,
  createPictures,
  drawsPictures,
  mayDrawPictures,
  NAME_QUESTION,
  type NoPicturesHere,
  type PictureOutput,
  type PicturesHere,
  placeRow,
  roomForPicture,
  SIGNS_QUESTION,
  terminalForPictures,
} from "./pictures-here.js";
import type { PictureHead } from "./small-picture.js";
import { createTerminalInputGuard, installTerminalInputGuard } from "./terminal-input-guard.js";
import { awaitAnswers, LAST_ANSWER } from "./terminal-input.js";

const ESC = "\u001b";
const END = `${ESC}\\`;
const KITTY = `${ESC}P>|kitty(0.46.2)${END}`;
const CELL = `${ESC}[6;36;16t`;

const uninstall: (() => void)[] = [];
afterEach(() => {
  for (const undo of uninstall.splice(0)) undo();
  vi.useRealTimers();
});

/** The keyboard of a chat: what a terminal sends goes through Ink's parser and the real input guard; `typed` is what reaches the message box. */
function keyboard(replies?: ReturnType<typeof askBackground>["replies"], now?: () => number) {
  const emitter = new EventEmitter();
  let typed = "";
  emitter.on("input", (event: string) => (typed += event));
  const guard = createTerminalInputGuard({
    exitWindowMs: 1,
    onExit: () => {},
    takesText: () => true,
    ...(replies === undefined ? {} : { replies }),
    ...(now === undefined ? {} : { now }),
  });
  uninstall.push(installTerminalInputGuard(emitter, guard, (error) => expect(error).toBe("none")));
  const parser = createInputParser();
  return {
    /** One read of the stream. What is unfinished in it Ink gives out at once, as here. */
    come(chunk: string): void {
      for (const event of parser.push(chunk)) emitter.emit("input", event);
      const pending = parser.flushPendingEscape();
      if (pending !== undefined) emitter.emit("input", pending);
    },
    typed: () => typed,
  };
}

const ENV = { TERM: "xterm-kitty", COLORTERM: "truecolor" };

/** A chat that asks for pictures. */
function asks(env: NodeJS.ProcessEnv = ENV, askTmux: AskTmux = async () => undefined) {
  const written: string[] = [];
  const told: (PicturesHere | NoPicturesHere)[] = [];
  askForPictures(
    {
      env,
      depth: "truecolor",
      isTTY: true,
      platform: "linux",
      write: (question) => written.push(question),
      askTmux,
    },
    (here) => told.push(here),
  );
  return { written, told };
}

describe("a terminal that answers late", () => {
  const ANSWERS = [
    KITTY,
    CELL,
    `${ESC}_Gi=31;OK${END}`,
    `${ESC}_Gi=31,e=T,U=1;OK${END}`,
    `${ESC}_Gi=31;EINVAL:no such action${END}`,
    LAST_ANSWER,
  ];

  it("types nothing of its answer into the message box, wherever the reads are cut", async () => {
    vi.useFakeTimers();
    const all = `${ANSWERS.join("")}hi`;
    for (let at = 0; at <= all.length; at += 1) {
      const heard: string[] = [];
      awaitAnswers((answer) => heard.push(answer));
      const keys = keyboard();
      keys.come(all.slice(0, at));
      keys.come(all.slice(at));
      await vi.advanceTimersByTimeAsync(200);
      // Not even an Esc: it would close a list or stop a job.
      expect(keys.typed(), `cut at ${at}`).toBe("hi");
      expect(heard, `cut at ${at}`).toEqual(ANSWERS);
    }
  });

  it("nor when it comes byte by byte", async () => {
    vi.useFakeTimers();
    const heard: string[] = [];
    awaitAnswers((answer) => heard.push(answer));
    const keys = keyboard();
    for (const byte of `${ANSWERS.join("")}hi`) {
      keys.come(byte);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(keys.typed()).toBe("hi");
    expect(heard).toEqual(ANSWERS);
  });

  it("nor while the answer about the background is awaited, which has a reader of its own", async () => {
    vi.useFakeTimers();
    const colour = `${ESC}]11;rgb:2828/2c2c/3434\u0007${ESC}[?62;22c`;
    const all = `${colour}${ANSWERS.join("")}hi`;
    for (let at = 0; at <= all.length; at += 1) {
      const io: BackgroundQuestionIo = {
        isTTY: true,
        write: () => {},
        subscribe: () => () => {},
      };
      const question = askBackground(io);
      question.handOver();
      const heard: string[] = [];
      awaitAnswers((answer) => heard.push(answer));
      const keys = keyboard(question.replies);
      keys.come(all.slice(0, at));
      keys.come(all.slice(at));
      await vi.advanceTimersByTimeAsync(200);
      // That reader gives on an Esc that stands alone at the end of a read, as before.
      const isItsEsc = at < colour.length && all[at - 1] === ESC;
      expect(keys.typed(), `cut at ${at}`).toBe(isItsEsc ? `${ESC}hi` : "hi");
      expect(question.answer(), `cut at ${at}`).toMatchObject({ colour: "#282c34" });
      expect(heard.at(-1), `cut at ${at}`).toBe(LAST_ANSWER);
    }
  });

  it("nor half an hour later", async () => {
    vi.useFakeTimers();
    const heard: string[] = [];
    awaitAnswers((answer) => heard.push(answer));
    const keys = keyboard();
    await vi.advanceTimersByTimeAsync(1_800_000);
    keys.come(`a${KITTY}${LAST_ANSWER}b`);
    await vi.advanceTimersByTimeAsync(200);
    expect(keys.typed()).toBe("ab");
    expect(heard).toEqual([KITTY, LAST_ANSWER]);
  });

  const ALL = [KITTY, CELL, `${ESC}_Gi=31,e=T,U=1;OK${END}`, LAST_ANSWER];

  it.each([0, 5, 30, 60, 200])(
    "nor when Esc is pressed %i ms before one, or between two of them",
    async (pause) => {
      vi.useFakeTimers();
      for (let before = 0; before < ALL.length; before += 1) {
        const heard: string[] = [];
        awaitAnswers((answer) => heard.push(answer));
        const keys = keyboard();
        keys.come(`${ALL.slice(0, before).join("")}${ESC}`);
        await vi.advanceTimersByTimeAsync(pause);
        keys.come(ALL.slice(before).join(""));
        await vi.advanceTimersByTimeAsync(200);
        expect(keys.typed(), `before answer ${before}`).toBe(ESC);
        expect(heard, `before answer ${before}`).toEqual(ALL);
      }
    },
  );

  it("nor when Esc and an answer come in one read", async () => {
    vi.useFakeTimers();
    for (let before = 0; before < ALL.length; before += 1) {
      const heard: string[] = [];
      awaitAnswers((answer) => heard.push(answer));
      const keys = keyboard();
      keys.come(`${ALL.slice(0, before).join("")}${ESC}${ALL.slice(before).join("")}`);
      await vi.advanceTimersByTimeAsync(200);
      expect(keys.typed(), `before answer ${before}`).toBe(ESC);
      expect(heard, `before answer ${before}`).toEqual(ALL);
    }
  });

  it.each([49, 60, 200, 900, 1_100, 3_000])(
    "nor when its line hangs for %i ms anywhere: at the most an Esc, and the pictures come",
    async (pause) => {
      vi.useFakeTimers();
      const all = ALL.join("");
      for (let at = 1; at < all.length; at += 1) {
        const heard: string[] = [];
        awaitAnswers((answer) => heard.push(answer));
        const keys = keyboard();
        keys.come(all.slice(0, at));
        await vi.advanceTimersByTimeAsync(pause);
        keys.come(`${all.slice(at)}hi`);
        await vi.advanceTimersByTimeAsync(200);
        // Behind its first two signs it can be Alt+P or Alt+_ as well, so that key is given on.
        const isKey = pause > 49 && /\u001b[P_[]?$/u.test(all.slice(0, at));
        expect(keys.typed(), `cut at ${at}`).toMatch(isKey ? /^(?:\u001b[P_[]?)?hi$/u : /^hi$/u);
        expect(heard, `cut at ${at}`).toEqual(ALL);
      }
    },
  );

  it("nor when single signs of it come between long pauses: the rest is still taken out", async () => {
    vi.useFakeTimers();
    for (const [first, one, rest] of [
      [`${ESC}P>`, "|", `kitty(0.46.2)${END}`],
      [`${ESC}[6;3`, "6", ";16t"],
      [`${ESC}[`, "6", ";36;16t"],
      [ESC, "P", `>|kitty(0.46.2)${END}`],
    ] as const) {
      const heard: string[] = [];
      awaitAnswers((answer) => heard.push(answer));
      const keys = keyboard();
      for (const piece of [first, one, rest]) {
        keys.come(piece);
        await vi.advanceTimersByTimeAsync(1_500);
      }
      keys.come(LAST_ANSWER);
      expect(heard).toEqual([first + one + rest, LAST_ANSWER]);
      // What can have been typed by hand is given on, and nothing else.
      expect([ESC, `${ESC}P`, `${ESC}[6`, ""]).toContain(keys.typed());
    }
  });

  it("but Esc and an answer that a person types letter by letter are no answer", async () => {
    vi.useFakeTimers();
    for (const words of ["[0n", "[6;36;16t", "_Gi=1", "P>|x"]) {
      const heard: string[] = [];
      awaitAnswers((answer) => heard.push(answer));
      const keys = keyboard();
      for (const key of [ESC, ...words]) {
        keys.come(key);
        await vi.advanceTimersByTimeAsync(120);
      }
      expect(keys.typed()).toBe(`${ESC}${words}`);
      expect(heard).toEqual([]);
    }
  });

  it("nor when a person types while half of one is there: every key arrives, and the answer too", async () => {
    vi.useFakeTimers();
    for (const key of [`${ESC}[A`, "\r", "ä", ESC, `${ESC}[27u`, `${ESC}b`]) {
      const heard: string[] = [];
      awaitAnswers((answer) => heard.push(answer));
      const keys = keyboard();
      keys.come(KITTY.slice(0, 7));
      await vi.advanceTimersByTimeAsync(60);
      keys.come(key);
      await vi.advanceTimersByTimeAsync(60);
      // One key came in the middle, so a letter behind it is one as well.
      const isLetterToo = key !== ESC;
      if (isLetterToo) keys.come("k");
      await vi.advanceTimersByTimeAsync(60);
      keys.come(`${KITTY.slice(7)}${LAST_ANSWER}`);
      await vi.advanceTimersByTimeAsync(200);
      expect(keys.typed()).toBe(`${key}${isLetterToo ? "k" : ""}`);
      expect(heard).toEqual([KITTY, LAST_ANSWER]);
    }
  });

  it("with keys between the answers, each cut once behind its third sign: every key arrives, and nothing else", async () => {
    vi.useFakeTimers();
    let seed = 11;
    const next = (): number =>
      (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const KEYS = ["a", "ä", "[", "P", "_", "0n", " ", "\r", "\u007f", ESC, `${ESC}[A`];
    KEYS.push(`${ESC}[5~`, `${ESC}[6~`, `${ESC}[6;5~`, `${ESC}[1;5C`, `${ESC}b`, `${ESC}OP`);
    const wrong: string[] = [];
    for (let run = 0; run < 3_000; run += 1) {
      const heard: string[] = [];
      awaitAnswers((answer) => heard.push(answer));
      const keys = keyboard();
      const reads: string[] = [];
      let typed = "";
      let count = 0;
      for (const answer of ALL) {
        if (next() < 0.4) {
          const key = KEYS[Math.floor(next() * KEYS.length)]!;
          reads.push(key);
          typed += key;
        }
        // Behind the first three signs and not in the middle of its end, so that no half of it is a key.
        const cut = Math.min(3 + Math.floor(next() * (answer.length - 2)), answer.length);
        if (answer[cut - 1] === ESC) continue;
        reads.push(answer.slice(0, cut), answer.slice(cut));
        count += 1;
      }
      for (const read of reads) {
        keys.come(read);
        await vi.advanceTimersByTimeAsync(Math.floor(next() * [40, 900, 3_000][run % 3]!));
      }
      await vi.advanceTimersByTimeAsync(2_000);
      const isRight = keys.typed() === typed && heard.length === count;
      if (!isRight) wrong.push(JSON.stringify([typed, keys.typed(), reads]));
      for (const undo of uninstall.splice(0)) undo();
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  });

  it("and words that come in one piece behind Esc are typed, also when they begin like an answer", async () => {
    vi.useFakeTimers();
    for (const words of ["_Global", "P> quote", "[0] first", "[6] sixth", "[6;no]", "_Go = 1"]) {
      awaitAnswers(() => {});
      const keys = keyboard();
      keys.come(ESC);
      await vi.advanceTimersByTimeAsync(300);
      keys.come(words);
      await vi.advanceTimersByTimeAsync(300);
      expect(keys.typed()).toBe(`${ESC}${words}`);
    }
  });

  it("and Esc no longer waits when no answer has come for half a minute", async () => {
    vi.useFakeTimers();
    const heard: string[] = [];
    awaitAnswers((answer) => heard.push(answer));
    const keys = keyboard();
    await vi.advanceTimersByTimeAsync(31_000);
    keys.come(ESC);
    expect(keys.typed()).toBe(ESC);
    await vi.advanceTimersByTimeAsync(1_000);
    // One that comes after all, cut behind its first byte.
    keys.come(ESC);
    await vi.advanceTimersByTimeAsync(300);
    keys.come(`${KITTY.slice(1)}${CELL}${LAST_ANSWER}`);
    await vi.advanceTimersByTimeAsync(200);
    expect(keys.typed()).toBe(`${ESC}${ESC}`);
    expect(heard).toEqual([KITTY, CELL, LAST_ANSWER]);
  });

  it("control: without the reader the answer stands in the message box, as it did in older versions of iTerm2", () => {
    const keys = keyboard();
    keys.come(`${ESC}_Gi=31;OK${END}`);
    expect(keys.typed()).toContain("Gi=31;OK");
  });

  it("takes no key and no letter that a person types meanwhile", async () => {
    vi.useFakeTimers();
    awaitAnswers(() => {});
    const keys = keyboard();
    const typed = [`${ESC}P`, "x", `${ESC}_`, "G", "o", ESC, "[", `${ESC}[A`, "\r", `${ESC}[6~`];
    for (const key of typed) {
      keys.come(key);
      await vi.advanceTimersByTimeAsync(1_100);
    }
    expect(keys.typed()).toBe(typed.join(""));
    awaitAnswers(() => {});
    keys.come(LAST_ANSWER);
  });

  it("Esc waits a twentieth of a second at the most, and only while an answer is out", async () => {
    vi.useFakeTimers();
    awaitAnswers(() => {});
    const keys = keyboard();
    keys.come(ESC);
    expect(keys.typed()).toBe("");
    await vi.advanceTimersByTimeAsync(50);
    expect(keys.typed()).toBe(ESC);
    keys.come(ESC);
    keys.come("\u001b[B");
    expect(keys.typed()).toBe(`${ESC}${ESC}${ESC}[B`);
    keys.come(LAST_ANSWER);
    keys.come(ESC);
    expect(keys.typed()).toBe(`${ESC}${ESC}${ESC}[B${ESC}`);
  });

  it("leaves everything as it is once the last answer has come", () => {
    awaitAnswers(() => {});
    const keys = keyboard();
    keys.come(`${LAST_ANSWER}`);
    keys.come(`${ESC}P>|kitty`);
    expect(keys.typed()).toBe(`${ESC}P>|kitty`);
  });
});

describe("which terminal draws pictures", () => {
  it.each([
    ["kitty(0.46.2)", true],
    ["kitty(0.28.0)", true],
    ["kitty(1.0)", true],
    ["kitty(0.27.1)", "ask"],
    ["ghostty 1.4.0-main+abc", true],
    ["ghostty 0.9", "ask"],
    ["iTerm2 3.7.10", true],
    ["iTerm2 3.8.0beta1", true],
    ["iTerm2 3.7.9", "ask"],
    ["iTerm2 3.6.12", "ask"],
    ["iTerm2 3.7.20261220-nightly", true],
    ["iTerm2 3.7.20261029-nightly", "ask"],
    ["WezTerm 20240203-110809-5046fc22", "ask"],
    ["foot(1.16.2)", false],
    ["XTerm(390)", false],
    ["tmux 3.4", false],
    ["VTE(7600)", false],
    ["", false],
    ["not kitty(0.46.2)", false],
  ])("%s: %s", (terminal, draws) => {
    expect(drawsPictures(terminal)).toBe(draws);
  });

  const may = (env: NodeJS.ProcessEnv, more: object = {}): boolean =>
    mayDrawPictures({ env, depth: "truecolor", isTTY: true, platform: "darwin", ...more });

  it("asks nobody whose name is known to be another one, or who has no whole colours", () => {
    expect(may(ENV)).toBe(true);
    expect(may({ TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" })).toBe(true);
    expect(may({ TERM: "xterm-256color" })).toBe(true); // over ssh nothing else is said
    expect(may({ TERM: "xterm-kitty", TERM_PROGRAM: "Apple_Terminal" })).toBe(true); // started from there
    for (const TERM_PROGRAM of ["Apple_Terminal", "vscode", "WarpTerminal"])
      expect(may({ TERM: "xterm-256color", TERM_PROGRAM })).toBe(false);
    for (const name of ["VTE_VERSION", "WT_SESSION", "KONSOLE_VERSION", "STY", "ZELLIJ"])
      expect(may({ TERM: "xterm-256color", [name]: "1" })).toBe(false);
    expect(may({ ...ENV, NO_COLOR: "1" })).toBe(false);
    expect(may({ TERM: "dumb" })).toBe(false);
    expect(may({})).toBe(false);
    expect(may(ENV, { isTTY: false })).toBe(false);
    expect(may(ENV, { isPlain: true })).toBe(false);
    expect(may(ENV, { depth: "ansi256" })).toBe(false);
    expect(may(ENV, { platform: "win32" })).toBe(false);
  });

  it("takes the name, the size of a cell and nothing else from the answers", () => {
    const { written, told } = asks();
    expect(written).toEqual([NAME_QUESTION]);
    const keys = keyboard();
    keys.come(`${KITTY}${CELL}`);
    expect(told).toEqual([]);
    keys.come(LAST_ANSWER);
    expect(told).toEqual([
      { cell: { width: 16, height: 36 }, isInTmux: false, terminal: "kitty(0.46.2)" },
    ]);
    expect(written).toHaveLength(1);
    expect(keys.typed()).toBe("");
  });

  it("believes no cell that cannot be, and does without the size", () => {
    for (const size of ["", `${ESC}[6;0;0t`, `${ESC}[6;99999;8t`]) {
      const { told } = asks();
      keyboard().come(`${KITTY}${size}${LAST_ANSWER}`);
      expect(told).toMatchObject([{ cell: { width: 8, height: 17 } }]);
    }
  });

  it("sends the question about pictures only to a terminal that takes it in, and believes only a whole yes", () => {
    const WEZTERM = `${ESC}P>|WezTerm 20261224-080000-abc${END}`;
    for (const [answer, draws] of [
      [`${ESC}_Gi=31,e=T,U=1;OK${END}`, true],
      [`${ESC}_GU=1,i=31,e=T;OK${END}`, true],
      [`${ESC}_Gi=31,e=T;OK${END}`, false],
      [`${ESC}_Gi=31;OK${END}`, false],
      [`${ESC}_Gi=31,e=T,U=1;EINVAL${END}`, false],
      ["", false],
    ] as const) {
      const { written, told } = asks({ TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" });
      const keys = keyboard();
      keys.come(`${WEZTERM}${CELL}${LAST_ANSWER}`);
      expect(written).toEqual([NAME_QUESTION, SIGNS_QUESTION]);
      expect(told).toEqual([]);
      keys.come(`${answer}${LAST_ANSWER}`);
      expect(told, answer).toEqual([
        draws
          ? {
              cell: { width: 16, height: 36 },
              isInTmux: false,
              terminal: "WezTerm 20261224-080000-abc",
            }
          : "terminal",
      ]);
      expect(keys.typed()).toBe("");
    }
    const xterm = asks({ TERM: "xterm-256color" });
    keyboard().come(`${ESC}P>|XTerm(390)${END}${LAST_ANSWER}`);
    expect(xterm.written).toEqual([NAME_QUESTION]);
    expect(xterm.told).toEqual(["terminal"]);
  });

  it("asks tmux about the terminal around it, and says when only its own setting holds pictures back", async () => {
    const tmux = (clients: string, passes: string) => {
      const asked: string[][] = [];
      const ask: AskTmux = async (args) => {
        asked.push([...args]);
        return args[0] === "display-message"
          ? "$3\n"
          : args[0] === "list-clients"
            ? clients
            : `${passes}\n`;
      };
      return { asked, ask };
    };
    const env = { TERM: "tmux-256color", TMUX: "/tmp/tmux-1/default,1,0", TMUX_PANE: "%7" };
    const kitty = "kitty(0.46.2)\tbpaste,RGB,title\t9\t20\n";
    const told = async (clients: string, passes: string, more: NodeJS.ProcessEnv = {}) => {
      const chat = asks({ ...env, ...more }, tmux(clients, passes).ask);
      keyboard().come(`${ESC}P>|tmux 3.4${END}${LAST_ANSWER}`);
      await vi.waitFor(() => expect(chat.told).toHaveLength(1));
      expect(chat.written).toEqual([NAME_QUESTION]);
      return chat.told[0];
    };
    expect(await told(kitty, "on")).toEqual({
      cell: { width: 9, height: 20 },
      isInTmux: true,
      terminal: "kitty(0.46.2)",
    });
    expect(await told(kitty, "all")).toMatchObject({ isInTmux: true });
    expect(await told(kitty, "off")).toBe("tmux");
    expect(await told("", "on")).toBe("terminal");
    expect(await told("kitty(0.46.2)\tbpaste\t9\t20\n", "on")).toBe("terminal"); // its colours do not come through whole
    expect(await told(`${kitty}XTerm(390)\tRGB\t9\t20\n`, "on")).toBe("terminal"); // somebody else looks on
    expect(await told("WezTerm 20261224\tRGB\t9\t20\n", "on")).toBe("terminal"); // cannot be asked through tmux
    expect(await told(kitty, "on", { TMUX_PANE: "%7; rm x" })).toBe("terminal");
    expect(await told(kitty, "on", { TMUX: "", TMUX_PANE: "" })).toBe("terminal"); // tmux runs on another computer
    // A window of kitty that was opened out of tmux is no tmux.
    const window = asks({ ...env, TERM: "xterm-kitty" }, tmux(kitty, "on").ask);
    keyboard().come(`${KITTY}${LAST_ANSWER}`);
    expect(window.told).toMatchObject([{ isInTmux: false }]);
  });
});

describe("how large a picture may be", () => {
  it("one: at most 56 columns, 14 rows and a third of the window; in a small window only its row", () => {
    expect(roomForPicture({ columns: 200, rows: 50 }, 116)).toEqual({ columns: 56, rows: 14 });
    expect(roomForPicture({ columns: 100, rows: 30 }, 96)).toEqual({ columns: 56, rows: 10 });
    expect(roomForPicture({ columns: 60, rows: 24 }, 52)).toBeUndefined();
    expect(roomForPicture({ columns: 80, rows: 24 }, 72)).toBeUndefined();
    expect(roomForPicture({ columns: 80, rows: 25 }, 72)).toEqual({ columns: 56, rows: 4 });
    expect(roomForPicture({ columns: 80, rows: 26 }, 72)).toEqual({ columns: 56, rows: 4 });
    expect(roomForPicture({ columns: 140, rows: 42 }, 116)).toEqual({ columns: 56, rows: 14 });
    expect(roomForPicture({ columns: 59, rows: 50 }, 55)).toBeUndefined();
    expect(roomForPicture({ columns: 200, rows: 24 }, 116)).toBeUndefined();
  });

  it("two stand beside each other where both get 40 columns; more of them never", () => {
    expect(roomForPicture({ columns: 200, rows: 50 }, 116, 2)).toEqual({ columns: 56, rows: 14 });
    expect(roomForPicture({ columns: 100, rows: 50 }, 96, 2)).toEqual({ columns: 47, rows: 14 });
    expect(roomForPicture({ columns: 85, rows: 50 }, 81, 2)).toBeUndefined();
    expect(roomForPicture({ columns: 200, rows: 50 }, 116, 3)).toBeUndefined();
  });

  it("is never larger than it is, and keeps its proportions", () => {
    const room = { columns: 56, rows: 14 };
    const cell = { width: 8, height: 18 };
    expect(cellsOf({ width: 1600, height: 1067 }, room, cell)).toEqual({ columns: 47, rows: 14 });
    expect(cellsOf({ width: 80, height: 36 }, room, cell)).toEqual({ columns: 10, rows: 2 });
    expect(cellsOf({ width: 1, height: 1 }, room, cell)).toEqual({ columns: 1, rows: 1 });
    expect(cellsOf({ width: 20_000, height: 3 }, room, cell)).toEqual({ columns: 56, rows: 1 });
    expect(cellsOf({ width: 3, height: 20_000 }, room, cell)).toEqual({ columns: 1, rows: 14 });
    // A page over a very high window: there are marks for 64 rows.
    const high = cellsOf({ width: 4_000, height: 4_000 }, { columns: 400, rows: 200 }, cell);
    expect(high.rows).toBe(64);
    expect(cellWidth(placeRow(high.rows - 1, 3))).toBe(3);
  });

  it("its signs take one cell each", () => {
    expect(cellWidth(placeRow(0, 56))).toBe(56);
    expect(cellWidth(placeRow(63, 1))).toBe(1);
    expect(colourOf(0x01_02_03)).toBe("#010203");
  });
});

/** A terminal that takes what is written in its own time. */
function slowOutput() {
  const waiting: { readonly text: string; readonly done: () => void }[] = [];
  const got: string[] = [];
  const kept: string[] = [];
  const output: PictureOutput = {
    write: (text, done) => waiting.push({ text, done }),
    // Behind all that waits, as everything that is written.
    finish: (text) => {
      for (const one of waiting.splice(0)) {
        got.push(one.text);
        one.done();
      }
      got.push(text);
    },
    keep: (back) => kept.push(back),
  };
  return {
    output,
    got,
    kept,
    /** Takes the next piece. */
    async take(): Promise<boolean> {
      await new Promise((next) => setImmediate(next));
      const one = waiting.shift();
      if (one === undefined) return false;
      got.push(one.text);
      one.done();
      return true;
    },
    async takeAll(): Promise<void> {
      while (await this.take());
    },
  };
}
const ordersIn = (text: string): string[] =>
  [...text.matchAll(/\u001b_G([^;\u001b]*)(?:;([^\u001b]*))?\u001b\\/gu)].map(([, keys]) => keys!);
const dataIn = (text: string): Buffer =>
  Buffer.from(
    [...text.matchAll(/\u001b_G[^;\u001b]*;([^\u001b]*)\u001b\\/gu)]
      .map(([, data]) => data)
      .join(""),
    "base64",
  );

describe("handing a picture over", () => {
  const PNG = Buffer.from(Array.from({ length: 60_000 }, (_, at) => (at * 31) & 255));
  const cells = { columns: 40, rows: 9 };

  it("sends it whole, once, in pieces the terminal takes, and says when it is there", async () => {
    const terminal = slowOutput();
    const hand = createPictureHand(terminal.output, false, 70);
    const { id, there } = hand.give(PNG, cells);
    let isThere = false;
    void there.then((is) => (isThere = is));
    expect(id).toBe(70);
    await terminal.take();
    expect(isThere).toBe(false);
    await terminal.takeAll();
    expect(await there).toBe(true);
    const orders = ordersIn(terminal.got.join(""));
    expect(orders[0]).toBe("a=T,f=100,q=2,i=70,p=1,U=1,c=40,r=9,m=1");
    expect(orders.slice(1, -1).every((order) => order === "q=2,m=1")).toBe(true);
    expect(orders.at(-1)).toBe("q=2,m=0");
    expect(dataIn(terminal.got.join("")).equals(PNG)).toBe(true);
    for (const [, data = ""] of terminal.got.join("").matchAll(/;([^\u001b]*)\u001b\\/gu)) {
      expect(data.length).toBeLessThanOrEqual(4_096);
      expect(data.length % 4).toBe(0);
    }
  });

  it("two at once do not mix: the terminal takes one picture after the other", async () => {
    const terminal = slowOutput();
    const hand = createPictureHand(terminal.output, false, 70);
    const all = [hand.give(PNG, cells), hand.give(PNG, cells)];
    hand.resize(70, { columns: 20, rows: 4 });
    await terminal.takeAll();
    expect(await Promise.all(all.map(({ there }) => there))).toEqual([true, true]);
    const orders = ordersIn(terminal.got.join(""));
    const second = orders.findIndex((order) => order.includes("i=71"));
    expect(orders[second - 1]).toBe("q=2,m=0");
    expect(orders.at(-1)).toBe("a=p,q=2,i=70,p=1,U=1,c=20,r=4");
  });

  it("a picture that is taken back on its way ends there, and the next one comes whole", async () => {
    const terminal = slowOutput();
    const hand = createPictureHand(terminal.output, false, 70);
    const first = hand.give(PNG, cells);
    await terminal.take();
    hand.takeBack(first.id);
    const second = hand.give(PNG, cells);
    await terminal.takeAll();
    expect(await first.there).toBe(false);
    expect(await second.there).toBe(true);
    const said = terminal.got.join("");
    const cut = said.indexOf(`${ESC}_Gq=2,m=0${END}${ESC}_Gq=2,a=d,d=I,i=70${END}`);
    expect(cut).toBeGreaterThan(0);
    expect(dataIn(said.slice(cut)).equals(PNG)).toBe(true);
    expect(hand.count()).toBe(1);
  });

  it("gives everything back at the end, also what is on its way out, and nothing is said behind it", async () => {
    const terminal = slowOutput();
    const hand = createPictureHand(terminal.output, false, 70);
    hand.give(Buffer.from("a"), cells);
    hand.give(Buffer.from("b"), cells);
    await terminal.takeAll();
    hand.give(PNG, cells);
    await terminal.take();
    hand.takeBack(70);
    hand.end();
    hand.end();
    const last = terminal.got.at(-1)!;
    expect(ordersIn(last)).toEqual([
      "q=2,m=0",
      "q=2,a=d,d=I,i=70",
      "q=2,a=d,d=I,i=71",
      "q=2,a=d,d=I,i=72",
    ]);
    expect(await hand.give(PNG, cells).there).toBe(false);
    await terminal.takeAll();
    expect(terminal.got.at(-1)).toBe(last);
    expect(terminal.kept.at(-1)).toBe("");
  });

  it("says after each change what a guard has to say when the chat is gone without a word", async () => {
    const terminal = slowOutput();
    const hand = createPictureHand(terminal.output, false, 70);
    hand.give(PNG, cells);
    expect(ordersIn(terminal.kept.at(-1)!)).toEqual(["q=2,m=0", "q=2,a=d,d=I,i=70"]);
    expect(terminal.kept.at(-1)).toMatch(/^\u001b\\/u); // a string that broke off ends first
    await terminal.takeAll();
    hand.takeBack(70);
    await terminal.takeAll();
    expect(terminal.kept.at(-1)).toBe("");
  });

  it("inside tmux every order is wrapped, with each ESC twice", async () => {
    const terminal = slowOutput();
    const hand = createPictureHand(terminal.output, true, 70);
    hand.give(Buffer.from("abc"), cells);
    await terminal.takeAll();
    expect(terminal.got.join("")).toBe(
      `${ESC}Ptmux;${ESC}${ESC}_Ga=T,f=100,q=2,i=70,p=1,U=1,c=40,r=9,m=0;YWJj${ESC}${ESC}\\${END}`,
    );
  });

  it("begins with another number each time: another program can have pictures in this window", () => {
    const first = (): number =>
      createPictureHand(slowOutput().output, false).give(Buffer.from("a"), cells).id;
    expect(first()).not.toBe(first());
    expect(first()).toBeGreaterThan(0xff_ff);
  });

  it("goes behind a picture of the chat that is still on its way, past the look for keys, and nothing of it is held back", async () => {
    const written: string[] = [];
    const stream = new Writable({
      decodeStrings: false,
      write: (chunk: string, _encoding, done) => {
        written.push(chunk);
        setImmediate(done);
      },
    }) as unknown as NodeJS.WriteStream;
    const mask = new OutputMaskStream({
      always: [],
      triggers: [],
      candidateRuns: true,
      gated: () => [],
      gatedFailClosed: () => true, // the saved keys cannot be read: every long run of letters can be one
      placeholder: "[redacted]",
    });
    const plain = stream.write;
    stream.write = ((text: string) => plain.call(stream, mask.push(text))) as never;
    stream.write("[frame] \u001b[0m\n");
    const { write } = terminalForPictures(stream);
    const secretLike = Buffer.from("Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A").toString("base64");
    await new Promise<void>((done) => write(`${ESC}_Gm=0;${secretLike}${END}`, done));
    expect(written.join("")).toBe(`[frame] \u001b[0m\n${ESC}_Gm=0;${secretLike}${END}`);
    stream.write(`${secretLike}\n`);
    expect(written.join("")).not.toMatch(new RegExp(`${secretLike}\n$`, "u")); // control: the look for keys is at work
  });
});

describe("all pictures of a chat", () => {
  const head: PictureHead = { kind: "png", width: 800, height: 360, turned: 1, stamp: "1" };
  const newer: PictureHead = { ...head, stamp: "2" };
  const here: PicturesHere = { cell: { width: 8, height: 18 }, isInTmux: false, terminal: "kitty" };
  const cells = { columns: 56, rows: 11 };

  function chat(make?: Parameters<typeof createPictures>[0]["make"], more: object = {}) {
    const terminal = slowOutput();
    const made: string[] = [];
    const pictures = createPictures({
      here: { ...here, ...more },
      output: terminal.output,
      ground: () => [0, 0, 0],
      make:
        make ??
        (async (file) => {
          made.push(file);
          return { png: Buffer.from(file), width: 1, height: 1 };
        }),
    });
    return { terminal, made, pictures };
  }

  it("reads and hands over a picture once, however many places show it", async () => {
    const { pictures, made, terminal } = chat();
    const told = vi.fn();
    const places = [1, 2, 3].map(() => pictures.show("a.png", head, cells, told));
    expect(places.map((place) => place.state().kind)).toEqual(["coming", "coming", "coming"]);
    await terminal.takeAll();
    expect(places.map((place) => place.state().kind)).toEqual(["there", "there", "there"]);
    expect(made).toEqual(["a.png"]);
    expect(ordersIn(terminal.got.join(""))).toHaveLength(1);
    expect(told).toHaveBeenCalled();
  });

  it("a file that is written again is another picture, and the old one stays where it stands", async () => {
    const { pictures, made, terminal } = chat();
    const old = pictures.show("a.png", head, cells, () => {});
    await terminal.takeAll();
    const now = pictures.show("a.png", newer, cells, () => {});
    await terminal.takeAll();
    expect(made).toEqual(["a.png", "a.png"]);
    expect(old.state()).not.toEqual(now.state());
  });

  it("another size of the window sends one short order and no picture", async () => {
    const { pictures, terminal } = chat();
    const place = pictures.show("a.png", head, cells, () => {});
    await terminal.takeAll();
    terminal.got.length = 0;
    place.resize(cells);
    place.resize({ columns: 30, rows: 6 });
    await terminal.takeAll();
    expect(ordersIn(terminal.got.join(""))).toEqual([expect.stringMatching(/^a=p,.*c=30,r=6$/u)]);
  });

  it("one that comes back in another size of the window is not read or sent again", async () => {
    const { pictures, made, terminal } = chat();
    pictures.show("a.png", head, cells, () => {}).leave();
    const kept = pictures.show("a.png", head, cells, () => {});
    await terminal.takeAll();
    kept.leave();
    const back = pictures.show("a.png", head, { columns: 30, rows: 6 }, () => {});
    await terminal.takeAll();
    expect(back.state().kind).toBe("there");
    expect(made).toEqual(["a.png"]);
    expect(ordersIn(terminal.got.join("")).at(-1)).toMatch(/^a=p,.*c=30,r=6$/u);
    // A page over the whole window needs more points than that.
    back.leave();
    pictures.show("a.png", head, { columns: 150, rows: 40 }, () => {});
    await terminal.takeAll();
    expect(made).toEqual(["a.png", "a.png"]);
  });

  it("keeps the last twelve that nobody sees and gives the others back", async () => {
    const { pictures, terminal } = chat();
    const seen = pictures.show("seen.png", head, cells, () => {});
    for (let one = 0; one < 20; one += 1)
      pictures.show(`${one}.png`, head, cells, () => {}).leave();
    await terminal.takeAll();
    const orders = ordersIn(terminal.got.join(""));
    // Of the twenty only those are read that are still wanted when their turn comes.
    expect(orders.filter((order) => order.startsWith("a=T")).length).toBeLessThanOrEqual(14);
    expect(seen.state().kind).toBe("there");
    pictures.end();
    expect(terminal.kept.at(-1)).toBe("");
  });

  it("says why one cannot be shown, until the file is another one", async () => {
    const { pictures, terminal } = chat(async () => "broken");
    const told = vi.fn();
    const place = pictures.show("a.png", head, cells, told);
    await terminal.takeAll();
    expect(place.state()).toEqual({ kind: "not", why: "broken" });
    expect(told).toHaveBeenCalledTimes(1);
    expect(pictures.whyNot("a.png", "1")).toBe("broken");
    expect(pictures.whyNot("a.png", "2")).toBeUndefined();
  });

  it("lets no frame be written as one where that can drop the pictures of the chat, and only while there are some", async () => {
    for (const [terminal, isInTmux, may] of [
      ["kitty(0.46.2)", false, false],
      ["kitty(0.51.1)", false, false],
      ["kitty(0.51.2)", false, true],
      ["kitty(0.46.2)", true, true],
      ["iTerm2 3.7.10", false, true],
      ["ghostty 1.2.0", false, true],
    ] as const) {
      const { pictures, terminal: screen } = chat(undefined, { terminal, isInTmux });
      expect(pictures.mayHoldFrames(), terminal).toBe(true);
      const place = pictures.show("a.png", head, cells, () => {});
      await screen.takeAll();
      expect(pictures.mayHoldFrames(), terminal).toBe(may);
      place.leave();
      expect(pictures.mayHoldFrames(), terminal).toBe(true);
    }
  });

  it("tries one again whose disk did not answer, but not at once", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      let why: "slow" | undefined = "slow";
      const { pictures, terminal } = chat(
        async () => why ?? { png: Buffer.from("a"), width: 1, height: 1 },
      );
      pictures.show("a.png", head, cells, () => {});
      await terminal.takeAll();
      now.mockReturnValue(29_000);
      expect(pictures.whyNot("a.png", "1")).toBe("slow");
      now.mockReturnValue(31_000);
      expect(pictures.whyNot("a.png", "1")).toBeUndefined();
      why = undefined;
      const again = pictures.show("a.png", head, cells, () => {});
      await terminal.takeAll();
      expect(again.state().kind).toBe("there");
    } finally {
      now.mockRestore();
    }
  });

  it("goes on with the next one when a reader fails", async () => {
    const { pictures, terminal } = chat(async (file) => {
      if (file === "bad.png") throw new Error("made up");
      return { png: Buffer.from(file), width: 1, height: 1 };
    });
    const bad = pictures.show("bad.png", head, cells, () => {});
    const good = pictures.show("good.png", head, cells, () => {});
    await terminal.takeAll();
    expect(bad.state()).toEqual({ kind: "not", why: "broken" });
    expect(good.state().kind).toBe("there");
  });
});

it("probes the terminal and creates picture caches only through chat/tui/inline-media.ts", () => {
  const source = path.resolve(import.meta.dirname, "../..");
  const own = /(?:pictures-here|small-picture|inline-media|components[\\/]Picture)\.tsx?$/u;
  const wakes =
    /import[^;]*\b(?:askForPictures|createPictures|smallPicture|Picture|PictureCells)\b[^;]*from "[^"]*\/(?:pictures-here|small-picture|Picture)\.js"/u;
  const users = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/u.test(name) && !/\.test\.tsx?$/u.test(name) && !own.test(name))
    .filter((name) => wakes.test(readFileSync(path.join(source, name), "utf8")));
  expect(users).toEqual([]);
});
