import { createInputParser } from "../../../node_modules/ink/build/input-parser.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cellWidth, countWideSigns } from "../cell-width.js";
import { askBackground } from "./background-question.js";
import {
  askingWidthsToo,
  expectWideSigns,
  readsEastAsian,
  signsOfReplies,
  startAsksWidths,
  WIDTH_QUERY,
  WIDTH_REPLIES,
} from "./sign-widths.js";
import { DA1_QUERY, OSC11_QUERY, queryTerminalBackground } from "./terminal-background.js";
import { createTerminalInputGuard } from "./terminal-input-guard.js";

const ESC = "\x1b";
const GREY = `${ESC}]11;rgb:2828/2c2c/3434\x07`;
const DA1 = `${ESC}[?62;22c`;

afterEach(() => countWideSigns(undefined));

/** What a terminal answers that draws `wide` signs in two cells, with the cursor in this column before the question. */
function places(wide: RegExp | undefined, column = 1, row = 7): string {
  const parts = WIDTH_QUERY.split(`${ESC}[6n`);
  return parts
    .slice(0, -1)
    .map((part, index) => {
      const signs = index === 0 ? [] : [...part.replaceAll(`${ESC}8`, "")];
      const cells = signs.reduce((sum, sign) => sum + (wide?.test(sign) === true ? 2 : 1), 0);
      return `${ESC}[${row};${column + cells}R`;
    })
    .join("");
}
const eachPlace = (all: string): readonly string[] => all.match(/\x1b\[\d+;\d+R/gu) ?? [];
const widths = (signs = "─●…→“я❯x中") => [...signs].map(cellWidth).join("");

function start(asks = { colour: true, widths: true }) {
  const writes: string[] = [];
  let early: ((chunk: string) => void) | undefined;
  let left = "";
  const question = askBackground(
    {
      isTTY: true,
      write: (data) => void writes.push(data),
      subscribe: (listener) => {
        early = listener;
        return () => (early = undefined);
      },
      giveBack: (text) => (left = text),
    },
    Date.now,
    asks,
  );
  const guard = createTerminalInputGuard({
    exitWindowMs: 1,
    onExit: () => {},
    replies: question.replies,
  });
  const parser = createInputParser();
  let reached = "";
  return {
    question,
    writes,
    come(chunk: string) {
      if (early !== undefined) return early(chunk);
      const pending = [...parser.push(chunk)];
      const cut = parser.flushPendingEscape();
      if (cut !== undefined) pending.push(cut);
      for (const event of pending) {
        const kept = guard.filter(event);
        if (typeof kept === "string") reached += kept;
      }
    },
    handOver() {
      question.handOver();
      if (left !== "") this.come(left);
      left = "";
    },
    reached: () => reached,
  };
}

describe("the question how wide signs are", () => {
  it("is asked before the others, in one write, and takes its signs back", () => {
    expect(start().writes).toEqual([WIDTH_QUERY + OSC11_QUERY + DA1_QUERY]);
    expect(start({ colour: false, widths: true }).writes).toEqual([WIDTH_QUERY + DA1_QUERY]);
    expect(start({ colour: true, widths: false }).writes).toEqual([OSC11_QUERY + DA1_QUERY]);
    expect(WIDTH_QUERY.endsWith(`${ESC}8${ESC}[K${ESC}[?2026l`)).toBe(true);
    expect(eachPlace(places(undefined))).toHaveLength(WIDTH_REPLIES);
  });

  it("changes nothing where every sign takes one cell", () => {
    start().come(places(undefined) + GREY + DA1);
    expect(widths()).toBe("111111112");
  });

  it("counts with what the terminal says, by kind", () => {
    start().come(places(/[^ -~]/u) + GREY + DA1);
    expect(widths()).toBe("222222212");
    // The old console of Windows with a Chinese font.
    start().come(places(/[●○■▲◇·…→←↑↓“”‘’—–×÷°≥≤≈αΩяж]/u) + DA1);
    expect(widths()).toBe("122222112");
  });

  it("is heard after the first screen too, in any pieces, and none of it is typed", () => {
    for (const size of [1, 2, 3, 4, 5, 9, 1_000]) {
      countWideSigns(undefined);
      const t = start();
      t.handOver();
      const all = `a${places(/[^ -~]/u)}${GREY}${DA1}b`;
      for (let at = 0; at < all.length; at += size) t.come(all.slice(at, at + size));
      expect([size, widths(), t.reached().replaceAll(ESC, "")]).toEqual([size, "222222212", "ab"]);
    }
  });

  it("is heard late too by a chat that came without the first screen", () => {
    askingWidthsToo({ isTTY: true, write: () => {}, subscribe: () => () => {} }).write(DA1_QUERY);
    const guard = createTerminalInputGuard({ exitWindowMs: 1, onExit: () => {} });
    const kept = [...eachPlace(places(/[^ -~]/u)), DA1, "a"].map((event) => guard.filter(event));
    expect(kept.filter((event) => event !== undefined)).toEqual(["a"]);
    expect(widths()).toBe("222222212");
  });

  it("gives a key on that looks like an answer when none is awaited", () => {
    const F3 = `${ESC}[1;2R`; // with Shift
    const t = start();
    t.handOver();
    t.come(places(undefined) + F3 + DA1 + F3);
    expect(t.reached()).toBe(F3 + F3);
  });

  it("waits for a minute: after that a place of the cursor is a key again", () => {
    const F3 = `${ESC}[1;2R`;
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = start();
    t.handOver();
    vi.setSystemTime(Date.now() + 61_000);
    t.come(F3);
    vi.useRealTimers();
    expect(t.reached()).toBe(F3);
  });

  it("does not believe an answer that cannot be", () => {
    const said = eachPlace(places(/[^ -~]/u));
    expect(signsOfReplies(said)?.signs?.isTold).toBe(true);
    expect(signsOfReplies(said.slice(1))).toBeUndefined();
    expect(signsOfReplies([])).toBeUndefined();
    expect(signsOfReplies(said.map((_, index) => `${ESC}[${index};1R`))).toBeUndefined();
    expect(signsOfReplies(said.map(() => `${ESC}[7;80R`))).toBeUndefined();
  });

  it("stands before the question of the starts that wait", async () => {
    const writes: string[] = [];
    let hear: (chunk: string) => void = () => {};
    const io = {
      isTTY: true,
      write: (data: string) => {
        writes.push(data);
        const all = places(/[^ -~]/u) + GREY + DA1;
        hear(all.slice(0, 40));
        hear(all.slice(40));
      },
      subscribe: (listener: (chunk: string) => void) => {
        hear = listener;
        return () => {};
      },
    };
    expect((await queryTerminalBackground(askingWidthsToo(io)))?.colour).toBe("#282c34");
    expect(writes).toEqual([WIDTH_QUERY + OSC11_QUERY + DA1_QUERY]);
    await queryTerminalBackground(askingWidthsToo(io, true)); // with NO_COLOR nobody is asked for a colour
    expect(writes.slice(1)).toEqual([WIDTH_QUERY + DA1_QUERY]);
    expect(widths()).toBe("222222212");
  });
});

describe("who is asked, and what is expected before the answer", () => {
  it("expects wide signs for a person who reads Chinese, Japanese or Korean", () => {
    const reads = (env: NodeJS.ProcessEnv) => readsEastAsian(env, "linux");
    expect(reads({ LANG: "zh_CN.UTF-8" })).toBe(true);
    expect(reads({ LANG: "ja_JP.UTF-8", LC_CTYPE: "UTF-8" })).toBe(true);
    expect(reads({ LC_ALL: "ko" })).toBe(true);
    expect(reads({ LANG: "en_US.UTF-8" })).toBe(false);
    expect(reads({ LANG: "kok_IN" })).toBe(false);
    expect(reads({})).toBe(false);
    const before = widths();
    expectWideSigns({ LANG: "zh_CN.UTF-8" }, "win32"); // where no answer can be read, the signs are as they always were
    expect(widths()).toBe(before);
    expectWideSigns({ LANG: "zh_CN.UTF-8" }, "linux");
    expect(widths()).toBe("222222112");
  });

  it("asks no terminal that may print the question, and Windows only where such a font can be", () => {
    const asks = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = "linux", isTTY = true) =>
      startAsksWidths({ env, isTTY, platform, isPlain: false });
    expect(asks({ TERM: "xterm-256color" })).toBe(true);
    for (const TERM of ["dumb", "linux", "eterm-color"]) expect(asks({ TERM })).toBe(false);
    expect(asks({ TERM: "xterm" }, "linux", false)).toBe(false);
    expect(asks({ LANG: "zh_CN" }, "win32")).toBe(true);
    expect(startAsksWidths({ env: { LANG: "zh_CN" }, isTTY: true, isPlain: true })).toBe(false);
  });
});
