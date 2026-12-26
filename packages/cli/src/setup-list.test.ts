import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  linesFor,
  SetupScreens,
  shownRows,
  terminalKeys,
  wordRows,
  type ListTerminal,
} from "./setup-list.js";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";
const ESC = "\u001b";

/** A window that keeps what was written, and a clock that a test moves. */
function standIn(columns = 80, rows = 24) {
  let written = "";
  let isRaw = false;
  let isPaused = true;
  let at = 0;
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: (mode: boolean) => {
      isRaw = mode;
    },
    resume: () => {
      isPaused = false;
    },
    pause: () => {
      isPaused = true;
    },
  });
  Object.defineProperty(input, "isRaw", { get: () => isRaw });
  const output = Object.assign(new EventEmitter(), {
    columns,
    rows,
    write: (text: string) => {
      written += text;
      return true;
    },
  });
  return {
    terminal: { input, output } as unknown as ListTerminal,
    input,
    output,
    now: () => at,
    send: async (...reads: readonly string[]) => {
      at += 1_000;
      for (const read of reads) input.emit("data", Buffer.from(read));
      await Promise.resolve();
    },
    /** What stands on the screen: the last drawing. */
    screen: () =>
      written
        .slice(written.lastIndexOf("\u001b[J") + 1)
        .replace(/^\[J/u, "")
        .replace(/\u001b\[\?\d+[hl]/gu, "")
        .replace(/\r\n$/u, "")
        .split("\r\n"),
    written: () => written,
    held: () => ({ isRaw, isPaused, listeners: input.listenerCount("data") }),
  };
}

const LINES = ["Anthropic", "DeepSeek", "Groq"].map((words) => ({
  value: words.toLowerCase(),
  words,
}));

describe("a list at the terminal", () => {
  it("Down and Enter take the marked line, and the terminal is given back", async () => {
    const at = standIn();
    const screens = new SetupScreens(at.terminal, at.now);
    const picked = screens.pick("Whose key is it?", LINES);
    expect(at.held()).toEqual({ isRaw: true, isPaused: false, listeners: 1 });
    expect(at.screen()).toEqual([
      "Whose key is it?",
      "",
      "❯ Anthropic",
      "  DeepSeek",
      "  Groq",
      "",
      "Enter chooses · Esc back",
    ]);
    await at.send(DOWN, DOWN, DOWN, UP);
    expect(at.screen()[3]).toBe("❯ DeepSeek");
    await at.send(ENTER);
    expect(await picked).toEqual({ kind: "picked", value: "deepseek" });
    screens.end();
    screens.end();
    expect(at.held()).toEqual({ isRaw: false, isPaused: true, listeners: 0 });
    expect(at.written().endsWith("\u001b[?25h")).toBe(true);
  });

  it("typing leaves what holds it, Esc empties the search first and goes back next", async () => {
    const at = standIn();
    const picked = new SetupScreens(at.terminal, at.now).pick("Whose key is it?", LINES, {
      filters: true,
    });
    await at.send("d");
    await at.send("e");
    expect(at.screen()).toEqual([
      "Whose key is it?",
      "",
      "❯ DeepSeek",
      "",
      "Search: de",
      "",
      "Enter chooses · Esc back",
    ]);
    await at.send("x", ENTER);
    expect(at.screen()[2]).toBe("  Nothing found");
    await at.send(ESC);
    expect(at.screen().slice(2, 5)).toEqual(["❯ Anthropic", "  DeepSeek", "  Groq"]);
    await at.send(ESC);
    expect(await picked).toEqual({ kind: "back" });
  });

  it("the company that is called what was typed stands before the ones that only hold it", () => {
    const lines = [
      { value: 1, words: "Azure OpenAI" },
      { value: 2, words: "OpenAI" },
      { value: 3, words: "Something", alsoCalled: ["openai-chatgpt"] },
    ];
    expect(linesFor(lines, "OpenAI ").map(({ value }) => value)).toEqual([2, 3, 1]);
    expect(linesFor(lines, "").map(({ value }) => value)).toEqual([1, 2, 3]);
  });

  it("an Enter that was pressed for the screen before answers nothing", async () => {
    const at = standIn();
    const picked = new SetupScreens(at.terminal, at.now).pick("Whose key is it?", LINES);
    at.input.emit("data", ENTER);
    await at.send(DOWN, ENTER);
    expect(await picked).toEqual({ kind: "picked", value: "deepseek" });
  });

  it("Ctrl+C and a terminal that goes away stop it", async () => {
    const at = standIn();
    const picked = new SetupScreens(at.terminal, at.now).pick("Whose key is it?", LINES);
    await at.send("\u0003");
    expect(await picked).toEqual({ kind: "stopped" });
    const gone = standIn();
    const other = new SetupScreens(gone.terminal, gone.now).pick("Whose key is it?", LINES);
    gone.input.emit("end");
    expect(await other).toEqual({ kind: "stopped" });
  });

  it("keeps the marked line in a small window, and no row is wider than the window", async () => {
    const at = standIn(30, 12);
    const lines = Array.from({ length: 40 }, (_, index) => ({
      value: index,
      words: `company number ${index} with a long name`,
    }));
    const picked = new SetupScreens(at.terminal, at.now).pick("Whose key is it?", lines);
    await at.send(DOWN.repeat(20));
    expect(at.screen().length).toBeLessThan(12);
    expect(at.screen().every((row) => row.length < 30)).toBe(true);
    expect(at.screen().some((row) => row.startsWith("❯ company number 20"))).toBe(true);
    await at.send(ENTER);
    expect(await picked).toEqual({ kind: "picked", value: 20 });
    expect(shownRows(40, 39, 6)).toEqual({ from: 34, to: 40 });
  });
});

it("the search line shows no key, whole or in two pieces, and shows a pasted name once it is quiet", async () => {
  const at = standIn();
  void new SetupScreens(at.terminal, at.now).pick("Whose key is it?", LINES, { filters: true });
  const key = ["4f8e9a1c", "2b7d6e5f"].join("").repeat(2);
  await at.send(key.slice(0, 9), key.slice(9));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(at.written()).not.toContain(key.slice(0, 5));
  expect(at.written()).not.toContain(key.slice(9, 14));
  await at.send("\u0015", "deep");
  expect(at.screen()).toContain("Search: ••••");
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(at.screen()).toContain("Search: deep");
});

describe("a field at the terminal", () => {
  const KEY = "sk-made-up-0123456789";

  it("a hidden value is never written, also when it comes as a paste with its line end", async () => {
    const at = standIn();
    const filled = new SetupScreens(at.terminal, at.now).fill("Paste your API key", {
      hidden: true,
    });
    await at.send(`\u001b[200~${KEY.slice(0, 8)}`, `${KEY.slice(8)}\r\n\u001b[201~`);
    expect(at.screen()[2]).toBe(`❯ ${"•".repeat(KEY.length)}▏`);
    await at.send(ENTER);
    expect(await filled).toEqual({ kind: "filled", text: KEY });
    expect(at.written()).not.toContain(KEY.slice(0, 8));
    expect(at.written()).not.toContain(KEY.slice(8));
  });

  it("says what is wrong and keeps what was typed", async () => {
    const at = standIn();
    const filled = new SetupScreens(at.terminal, at.now).fill("The address", {
      check: (text) => (text === "ab" ? undefined : "Not this one."),
      from: "a",
    });
    await at.send(ENTER);
    expect(at.screen()).toContain("Not this one.");
    await at.send("bc", "\u007f", ENTER);
    expect(await filled).toEqual({ kind: "filled", text: "ab" });
  });

  it("hides an open value as soon as it looks like a key", async () => {
    const at = standIn();
    void new SetupScreens(at.terminal, at.now).fill("The address", {
      hidden: (text) => text.startsWith("sk-"),
    });
    await at.send("https://a");
    expect(at.screen()[2]).toBe("❯ •••••••••▏"); // it came in one piece: the rest may follow
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(at.screen()[2]).toBe("❯ https://a▏");
    await at.send("\u0015", "sk-abc");
    expect(at.screen()[2]).toBe("❯ ••••••▏");
  });
});

it("reads the keys of a terminal, several in one read too", () => {
  expect(terminalKeys(`${UP}\u001bOB\u001b[3~ab\r\u001b`)).toEqual([
    { kind: "up" },
    { kind: "down" },
    { kind: "text", text: "ab", pasted: false },
    { kind: "enter" },
    { kind: "back" },
  ]);
});

it("breaks a long text between its words", () => {
  expect(wordRows("one two  three", 7)).toEqual(["one two", "three"]);
});
