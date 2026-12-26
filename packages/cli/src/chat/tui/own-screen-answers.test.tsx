/**
 * A view on the terminal's second screen that opens or closes right after the window has changed its size. tmux is asked then
 * where the cursor stands, and an answer that nobody waits for any more is typed text: it stood in the person's message.
 * However late it comes, it is taken; only what another program has read in between does not come any more.
 */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink reads both when it is loaded: whether it runs in CI, where it paints nothing, and whether the terminal is tmux. */
const savedEnv = vi.hoisted(() => {
  const { CI, CONTINUOUS_INTEGRATION, TERM, TMUX } = process.env;
  const saved = { CI, CONTINUOUS_INTEGRATION, TERM, TMUX };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  process.env.TERM = "tmux-256color";
  process.env.TMUX = "fixture";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { Box, render, Text, useInput, useStdout } from "ink";
import { useOwnScreen } from "./use-own-screen.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class Keys extends EventEmitter {
  readonly isTTY = true;
  readonly isRaw = true;
  private waiting = "";
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  read(): string | null {
    const chunk = this.waiting;
    this.waiting = "";
    return chunk === "" ? null : chunk;
  }
  press(chunk: string): void {
    this.waiting += chunk;
    this.emit("readable");
  }
}

/** A window that answers `late`r, as tmux does. */
class Window extends EventEmitter {
  readonly isTTY = true;
  columns = 60;
  rows = 16;
  answers = 0;
  questions = 0;
  /** Another program reads the terminal. */
  isElsewhere = false;
  readonly terminal = new Terminal({
    cols: 60,
    rows: 16,
    allowProposedApi: true,
    convertEol: true,
    windowOptions: { getWinSizeChars: true },
  });
  constructor(keys: Keys, late: number) {
    super();
    this.terminal.onData((answer) => {
      if (this.isElsewhere) return;
      this.answers += 1;
      setTimeout(() => keys.press(answer), late);
    });
  }
  write = (chunk: string): boolean => {
    if (chunk.includes("\u001b[18t")) this.questions += 1;
    this.terminal.write(chunk);
    return true;
  };
  resize(columns: number, rows: number): void {
    this.terminal.resize(columns, rows);
    Object.assign(this, { columns, rows });
    this.emit("resize");
  }
}

let holdFrames: (held: boolean) => void = () => {};

interface Shown {
  open: boolean;
  note?: string;
  rows: number;
  onKey: (key: string) => void;
}

function Chat({ open, note = "works", rows, onKey }: Shown) {
  useInput((input) => onKey(input));
  ({ holdFrames } = useStdout());
  const phase = useOwnScreen(open, { already: false });
  if (phase === "between") return null;
  const lines =
    phase === "chat"
      ? [`Omega ${note}`, "› input"]
      : Array.from({ length: rows - 1 }, (_, row) => `view ${row}`);
  return (
    <Box flexDirection="column">
      {lines.map((line) => (
        <Text key={line}>{line}</Text>
      ))}
    </Box>
  );
}

it.each([
  ["opens", 15, false],
  ["opens", 300, false],
  ["closes", 15, true],
  ["closes", 300, true],
])(
  "leaves no answer as typed text when it %s after a change of the size, %i ms late",
  async (_, late, before) => {
    const keys = new Keys();
    const window = new Window(keys, late);
    const typed: string[] = [];
    const draw = (open: boolean) => (
      <Chat open={open} rows={window.rows} onKey={(key) => void typed.push(key)} />
    );
    const app = render(draw(false), {
      stdout: window as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    cleanups.push(() => {
      app.unmount();
      window.terminal.dispose();
    });
    app.rerender(draw(before));
    await pause(150);
    window.resize(70, 20);
    app.rerender(draw(before));
    await pause(60);
    app.rerender(draw(!before));
    await pause(2 * late + 250);
    expect(window.answers).toBeGreaterThan(1);
    expect(typed).toEqual([]);
    // It did change, and the keys of the person arrive.
    expect(window.terminal.buffer.active.type).toBe(before ? "normal" : "alternate");
    keys.press("a");
    await pause(30);
    expect(typed).toEqual(["a"]);
  },
);

describe("after another program has had the terminal and read the answers", () => {
  const handedOver = async () => {
    const keys = new Keys();
    const window = new Window(keys, 15);
    const typed: string[] = [];
    const draw = (note: string) => (
      <Chat open={false} note={note} rows={window.rows} onKey={(key) => void typed.push(key)} />
    );
    const app = render(draw("works"), {
      stdout: window as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    cleanups.push(() => {
      app.unmount();
      window.terminal.dispose();
    });
    await pause(100);
    window.isElsewhere = true;
    window.resize(70, 20);
    app.rerender(draw("still works"));
    await pause(40);
    expect(window.questions).toBeGreaterThan(0);
    holdFrames(true);
    await pause(40);
    holdFrames(false);
    window.isElsewhere = false;
    return { window, typed, show: (note: string) => app.rerender(draw(note)) };
  };

  it("takes each answer that comes from then on", async () => {
    const { window, typed, show } = await handedOver();
    for (const note of ["is back", "goes on"]) {
      show(note);
      await pause(60);
    }
    await pause(100);
    expect(window.answers).toBeGreaterThan(1);
    expect(typed).toEqual([]);
  });

  it("does not take the terminal for one that never answers", async () => {
    const { window, typed, show } = await handedOver();
    await pause(2_100);
    const { questions } = window;
    window.resize(60, 18);
    show("is back");
    await pause(150);
    expect(window.questions).toBeGreaterThan(questions);
    expect(typed).toEqual([]);
  });
});
