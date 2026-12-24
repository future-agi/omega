/**
 * The terminal's answer to "what are you", cut into two or more reads as a network link can deliver it, through Ink's
 * own stdin reader: none of it is typed, and it still says what the terminal is.
 */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const savedEnv = vi.hoisted(() => {
  const saved: Record<string, string | undefined> = {};
  for (const name of [
    "TERM",
    "TERM_PROGRAM",
    "XTERM_VERSION",
    "TMUX",
    "STY",
    "VTE_VERSION",
    "WT_SESSION",
    "KONSOLE_VERSION",
  ]) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.TERM = "xterm-256color"; // names no terminal, so the chat asks
  return saved;
});

import { render, useInput } from "ink";
import { createElement } from "react";
import { ESC_WAIT_MS, joinSplitAnswers } from "./split-answer.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { ATTRIBUTES_QUERY, terminalOnResize } from "./terminal-rewrap.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

class Stdin extends EventEmitter {
  readonly isTTY = true;
  private readonly chunks: string[] = [];
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    return this.chunks.shift() ?? null;
  }
  receive(chunk: string): void {
    this.chunks.push(chunk);
    this.emit("readable");
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ESC = "\u001b";
const ATTRIBUTES = `${ESC}[?64;1;2c`;
const VERSION = `${ESC}[>41;390;0c`; // xterm, which cuts its lines on a resize
const ANSWER = ATTRIBUTES + VERSION;

const mounted: { unmount: () => void }[] = [];
const unmountAll = (): void => {
  for (const app of mounted.splice(0)) app.unmount();
};
afterEach(unmountAll);

/** A chat that has just asked, with no answer to an earlier one left. `typed` is what its key handlers get: the text, `<esc>` or `<enter>`. */
async function chatInput(): Promise<{ stdin: Stdin; typed: string[] }> {
  unmountAll();
  const typed: string[] = [];
  let written = "";
  const stdin = new Stdin();
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 80,
    rows: 24,
    write: (part: string) => {
      written += part;
      return true;
    },
  });
  function Handler() {
    useTerminalInputGuard({ exitWindowMs: 1_000, onExit: () => undefined });
    useInput((input, key) => {
      typed.push(key.escape ? "<esc>" : key.return ? "<enter>" : input);
    });
    return null;
  }
  mounted.push(
    render(createElement(Handler), {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    }),
  );
  await vi.waitFor(() => expect(written).toContain(ATTRIBUTES_QUERY));
  return { stdin, typed };
}

/** Separate reads: Ink has delivered what one left unfinished before the next comes, `gapMs` later or at once. */
async function receive(stdin: Stdin, parts: readonly string[], gapMs = 0): Promise<void> {
  for (const part of parts) {
    stdin.receive(part);
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    if (gapMs > 0) await sleep(gapMs);
  }
}

const cuts = Array.from({ length: ANSWER.length - 1 }, (_, i) => i + 1);

describe("an answer of the terminal that arrives in pieces", () => {
  it.each(cuts)("is not typed when it is cut after %i characters", async (cut) => {
    const { stdin, typed } = await chatInput();
    await receive(stdin, [ANSWER.slice(0, cut), ANSWER.slice(cut)]);
    expect(terminalOnResize(process.env)).toBe("cuts");
    stdin.receive("a");
    await sleep(100);
    expect(typed).toEqual(["a"]);
  });

  it("is not typed when each character arrives alone, or the second part comes much later", async () => {
    const slow = await chatInput();
    await receive(slow.stdin, [...ANSWER]);
    expect(terminalOnResize(process.env)).toBe("cuts");
    expect(slow.typed).toEqual([]);

    const late = await chatInput();
    await receive(late.stdin, [ANSWER.slice(0, 7), ANSWER.slice(7)], 400);
    expect(late.typed).toEqual([]);
  });

  it("is not typed after a lone escape character that was already taken for the Esc key", async () => {
    const { stdin, typed } = await chatInput();
    await receive(stdin, [ESC, "[?64;1", `;2c${VERSION}`], 150);
    expect(typed).toEqual(["<esc>"]);
    expect(terminalOnResize(process.env)).toBe("cuts");
  });

  it("does not take the keys that come in the same read as its end, or after an answer cut short", async () => {
    const joined = await chatInput();
    await receive(joined.stdin, [`${ESC}[?64;1`, ";2chello"], 5);
    expect(joined.typed).toEqual(["hello"]);

    const cutShort = await chatInput();
    await receive(cutShort.stdin, [`${ESC}[?64;1`, "h", "\r", `${ESC}[>4`, "\r"], 5);
    expect(cutShort.typed).toEqual(["h", "<enter>", "<enter>"]);

    const muchLater = await chatInput();
    await receive(muchLater.stdin, [`${ESC}[?64;1`], 1_200);
    await receive(muchLater.stdin, ["2"], 5);
    expect(muchLater.typed).toEqual(["2"]);
  });

  it("does not hold back the user's own keys", async () => {
    const { stdin, typed } = await chatInput();
    await receive(stdin, ["[", "?", "1"], 5); // typed: no escape character came before it
    expect(typed).toEqual(["[", "?", "1"]);
    stdin.receive(ESC); // could still be the start of the answer, but nothing follows it
    await sleep(100);
    expect(typed).toEqual(["[", "?", "1", "<esc>"]);
    await receive(stdin, ["[", "x"], 5);
    expect(typed).toEqual(["[", "?", "1", "<esc>", "[", "x"]);

    stdin.receive(ANSWER);
    await sleep(20);
    stdin.receive(ESC); // the answer is here: Esc is Esc at once
    await sleep(10);
    expect(typed.slice(6)).toEqual(["<esc>"]);
  });

  it("delivers Esc soon enough that Enter after it still sends the message", () => {
    vi.useFakeTimers();
    try {
      const emitter = new EventEmitter();
      const seen: [string, number][] = [];
      emitter.on("input", (event: string) => seen.push([event, Date.now()]));
      const uninstall = joinSplitAnswers(emitter, true);
      const pressed = Date.now();
      emitter.emit("input", ESC);
      vi.advanceTimersByTime(COMPOSER_ALT_ENTER_MS + ESC_WAIT_MS + 1);
      emitter.emit("input", "\r");
      expect(seen.map(([event]) => event)).toEqual([ESC, "\r"]);
      // An Enter within COMPOSER_ALT_ENTER_MS of Esc is Alt+Enter, a new line in the message.
      expect(seen[1]![1] - seen[0]![1]).toBeGreaterThanOrEqual(COMPOSER_ALT_ENTER_MS);
      expect(seen[0]![1] - pressed).toBeLessThanOrEqual(COMPOSER_ALT_ENTER_MS / 2);

      emitter.emit("input", ESC); // the chat ends while an Esc waits
      uninstall();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
