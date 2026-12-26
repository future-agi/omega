/**
 * What our copy of Ink does about rows of old frames above the window: in a smaller window the first rows of a card go above
 * its top, where nobody can erase them, and a larger one brings them back. The terminal here answers as tmux does.
 */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
    TERM: process.env.TERM,
    TMUX: process.env.TMUX,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  process.env.TERM = "tmux-256color";
  process.env.TMUX = "fixture"; // a terminal that is known to wrap its rows in a narrower window, as this one does
  return saved;
});

import { Terminal } from "@xterm/headless";
import { Box, render, Static, Text, useCursor, useInput, useStdout } from "ink";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** A window whose answers go to `keys`, as a terminal's do. */
class Window extends EventEmitter {
  readonly isTTY = true;
  written = "";
  answered = 0;
  readonly terminal: Terminal;
  constructor(
    public columns: number,
    public rows: number,
    answers: "all" | "cursor" | "none",
    keys: Keys,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 2_000,
      allowProposedApi: true,
      convertEol: true,
      windowOptions: { getWinSizeChars: answers === "all" },
    });
    this.terminal.onData((answer) => {
      if (answers === "none") return;
      this.answered += 1;
      keys.press(answer);
    });
    for (let line = 1; line <= 40; line += 1) this.terminal.write(`older ${line}.\n`);
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
  private put = (text: string) =>
    new Promise<void>((resolve) => this.terminal.write(text, resolve));
  /**
   * The window has a new size, and the program is told `late`r, as tmux does. A higher window takes rows back from above, as in
   * tmux; this terminal does so only when the cursor stands in the last row.
   */
  async resize(columns: number, rows: number, late = 0): Promise<void> {
    await this.put("");
    const { active } = this.terminal.buffer;
    if (rows > this.terminal.rows) {
      const line = active.baseY + active.cursorY;
      const column = active.cursorX + 1;
      await this.put(`\u001B[${this.terminal.rows};1H`);
      this.terminal.resize(this.terminal.cols, rows);
      await this.put(`\u001B[${line - active.baseY + 1};${column}H`);
    }
    this.terminal.resize(columns, rows);
    const tell = (): void => {
      Object.assign(this, { columns, rows });
      this.emit("resize");
    };
    if (late === 0) tell();
    else setTimeout(tell, late);
  }
  private lines(first: number, count: number): string[] {
    const { active } = this.terminal.buffer;
    return Array.from(
      { length: count },
      (_, row) => active.getLine(first + row)?.translateToString(true) ?? "",
    );
  }
  /** The rows of the chat in the order they stand there, without what was in the terminal before. */
  all = (): string[] =>
    this.lines(0, this.terminal.buffer.active.length).filter((line) => /^(?:row|card)/u.test(line));
  screen = (): string[] => this.lines(this.terminal.buffer.active.baseY, this.rows);
}

class Keys extends EventEmitter {
  readonly isTTY = true;
  readonly isRaw = true;
  private pending = "";
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const chunk = this.pending;
    this.pending = "";
    return chunk === "" ? null : chunk;
  }
  press(chunk: string): void {
    this.pending += chunk;
    this.emit("readable");
  }
}

let whenAnswered: (run: () => void) => void = (run) => run();

interface Shown {
  rows: number;
  card: number;
  /** The row of the cursor below the card: 1 is the input. */
  at: number;
}

/** Rows of text, a card over the input, and the cursor in the input. */
function Chat({ rows, card, at, onKey }: Shown & { onKey: (key: string) => void }) {
  useInput((input, key) => onKey(key.escape ? "Esc" : input));
  ({ whenAnswered } = useStdout());
  useCursor().setCursorPosition({ x: 2, y: card + at });
  return (
    <>
      <Static items={Array.from({ length: rows }, (_, row) => row + 1)}>
        {(row) => <Text key={row}>{`row ${row}.`}</Text>}
      </Static>
      <Box flexDirection="column" width="100%">
        {Array.from({ length: card }, (_, row) => `card ${row + 1} `).map((name) => (
          <Text key={name} wrap="truncate">
            {name + "=".repeat(200)}
          </Text>
        ))}
        <Text wrap="truncate">{"-".repeat(200)}</Text>
        <Text>{"> "}</Text>
        <Text wrap="truncate">{"-".repeat(200)}</Text>
      </Box>
    </>
  );
}

function chat(columns: number, rows: number, answers: "all" | "cursor" | "none" = "all") {
  const keys = new Keys();
  const window = new Window(columns, rows, answers, keys);
  const pressed: string[] = [];
  const props = { rows: 6, card: 0, at: 1, onKey: (key: string) => void pressed.push(key) };
  const app = render(<Chat {...props} />, {
    stdout: window as unknown as NodeJS.WriteStream,
    stdin: keys as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  cleanups.push(() => {
    app.unmount();
    window.terminal.dispose();
  });
  const show = (next: Partial<Shown>): void => {
    Object.assign(props, next);
    app.rerender(<Chat {...props} />);
  };
  return { window, keys, pressed, show, app };
}
const rowsUpTo = (last: number): string[] =>
  Array.from({ length: last }, (_, row) => `row ${row + 1}.`);
/** Until the window has rested and what was found in it is written. */
const rest = () => pause(700);

describe("rows of an old frame above the window", () => {
  it("do not come back with a larger window: a card that was answered in a small one", async () => {
    const { window, show } = chat(100, 30);
    await pause(60);
    show({ card: 14 });
    await pause(60);
    await window.resize(60, 12);
    await rest();
    show({ card: 0, rows: 20 });
    await pause(60);
    expect(window.all().join("\n")).toContain("card 1 ");
    await window.resize(100, 45);
    await rest();
    expect(window.all()).toEqual(rowsUpTo(20));
    expect(window.screen().filter((line) => line === ">")).toHaveLength(1);
    expect(window.screen().join("\n")).toContain("older 40.");
  });

  it("take no text with them when the window is larger than the program knows", async () => {
    const { window, show } = chat(100, 24);
    await pause(60);
    show({ card: 7 });
    await pause(60);
    // Large again before the next frame, which is counted for the small window: it goes up too far.
    await window.resize(60, 24);
    await window.resize(100, 24, 250);
    await rest();
    show({ card: 0, rows: 8 });
    await rest();
    expect(window.all()).toEqual(rowsUpTo(8));
  });

  it("take no text with them when a lower window has cut off the last row and the cursor moves", async () => {
    const { window, show } = chat(100, 24);
    await pause(60);
    show({ rows: 20 });
    await pause(60);
    await window.resize(100, 22, 200);
    show({ at: 0 });
    await pause(60);
    show({ rows: 21 });
    await rest();
    expect(window.all()).toEqual(rowsUpTo(21));
  });

  it("stay as they were in a terminal that does not answer, which is not asked for ever", async () => {
    const { window, show } = chat(100, 30, "none");
    await pause(60);
    for (let round = 0; round < 12; round += 1) {
      show({ card: 14 });
      await pause(20);
      await window.resize(60, 12);
      await pause(130);
      show({ card: 0, rows: 7 + round });
      await pause(20);
      await window.resize(100, 30);
      await pause(130);
    }
    await rest();
    expect(window.all().filter((line) => line.startsWith("row"))).toEqual(rowsUpTo(18));
    expect(window.written.split("\u001B[6n").length - 1).toBeLessThanOrEqual(16);
  }, 30_000);

  it("go with the cursor's place alone too, where the terminal does not tell its size", async () => {
    const { window, show } = chat(100, 30, "cursor");
    await pause(60);
    show({ card: 14 });
    await pause(60);
    await window.resize(60, 12);
    await rest();
    show({ card: 0, rows: 20 });
    await pause(60);
    await window.resize(100, 45);
    await rest();
    expect(window.all()).toEqual(rowsUpTo(20));
  });
});

describe("an answer of the terminal", () => {
  it("is no key, and an Esc that is read together with one is an Esc", async () => {
    const { window, keys, pressed } = chat(100, 30, "none");
    await pause(60);
    await window.resize(90, 30);
    await pause(10);
    keys.press("a\u001B\u001B[8;30;90t");
    await pause(20);
    keys.press("b");
    await rest();
    expect(pressed).toEqual(["a", "Esc", "b"]);
  });

  it("is waited for before another program gets the terminal, a tenth of a second at the most", async () => {
    const { window } = chat(100, 30);
    await pause(60);
    await window.resize(90, 30);
    await pause(200);
    await window.resize(80, 30);
    const asked = () =>
      window.written.split("\u001B[18t").length + window.written.split("\u001B[6n").length - 2;
    expect(asked()).toBeGreaterThan(window.answered);
    const open = await new Promise<number>((resolve) => {
      whenAnswered(() => resolve(asked() - window.answered));
    });
    expect(open).toBe(0);
    const silent = chat(100, 30, "none");
    await pause(60);
    await silent.window.resize(90, 30);
    const from = performance.now();
    await new Promise<void>((resolve) => {
      whenAnswered(resolve);
    });
    expect(performance.now() - from).toBeLessThan(400);
    let isNow = false;
    await rest();
    await pause(1500);
    whenAnswered(() => {
      isNow = true;
    });
    expect(isNow).toBe(true);
  });

  it("goes to whoever asked: the place of a click is no answer to a frame, and a late size is no key", async () => {
    const { window, keys, pressed } = chat(100, 30);
    await pause(60);
    await window.resize(90, 30);
    await rest();
    window.write = () => true; // the window does not answer for a moment
    window.columns = 80;
    window.emit("resize");
    await pause(150);
    keys.press("\u001B[7;3R");
    keys.press("\u001B[8;30;80t");
    await pause(20);
    expect(pressed).toEqual(["[7;3R"]);
  });

  it("is not asked for while the size of the window stays", async () => {
    const { window, show } = chat(100, 30);
    await pause(60);
    show({ card: 14, rows: 9 });
    await pause(60);
    show({ card: 0, rows: 40 });
    await rest();
    expect(window.written).not.toContain("\u001B[6n");
    expect(window.written).not.toContain("\u001B[18t");
  });
});
