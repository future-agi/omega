import { EventEmitter } from "node:events";
import { afterAll, afterEach, expect, it, vi } from "vitest";

/** Ink paints nothing again and again when it believes it runs in CI; it looks once, when it is loaded. */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { Box, render, Static, Text } from "ink";
import { useOwnScreen } from "./use-own-screen.js";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const COLUMNS = 60;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class Stdout extends EventEmitter {
  readonly isTTY = true;
  constructor(
    readonly columns: number,
    readonly rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
}

class Stdin extends EventEmitter {
  readonly isTTY = true;
  setRawMode(): void {}
  setEncoding(): void {}
  read(): null {
    return null;
  }
  ref(): void {}
  unref(): void {}
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A chat of printed rows with two rows at the bottom, and a view as high as the window. */
function Chat({ printed, open, rows }: { printed: string[]; open: boolean; rows: number }) {
  const phase = useOwnScreen(open, { already: false });
  return (
    <Box flexDirection="column">
      <Static items={printed}>{(line) => <Text key={line}>{line}</Text>}</Static>
      {phase === "view" ? (
        <Box height={rows} flexDirection="column">
          {Array.from({ length: rows }, (_, row) => (
            <Text key={row}>{`view ${row}`}</Text>
          ))}
        </Box>
      ) : phase === "chat" ? (
        <>
          <Text>Omega works</Text>
          <Text>› input</Text>
        </>
      ) : null}
    </Box>
  );
}

async function chat(older: number, rows = 16) {
  const terminal = new Terminal({
    cols: COLUMNS,
    rows,
    scrollback: 500,
    allowProposedApi: true,
    convertEol: true,
  });
  const printed = Array.from({ length: older }, (_, index) => `line ${index}`);
  const draw = (open: boolean) => <Chat printed={printed} open={open} rows={rows} />;
  const instance = render(draw(false), {
    stdout: new Stdout(COLUMNS, rows, terminal) as unknown as NodeJS.WriteStream,
    stdin: new Stdin() as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(() => instance.unmount());
  await pause(120);
  return {
    turn: async (open: boolean) => {
      instance.rerender(draw(open));
      await pause(120);
    },
    /** All rows of the screen that is shown, with what lies above the window, without the empty ones at the end. */
    all: (): string => {
      const buffer = terminal.buffer.active;
      return Array.from(
        { length: buffer.length },
        (_, row) => buffer.getLine(row)?.translateToString(true) ?? "",
      )
        .join("\n")
        .trimEnd();
    },
  };
}

it.each([
  ["in a window with room below it", 3],
  ["at the bottom of the window", 40],
])("a chat %s stands as before, however often the view was opened and closed", async (_, older) => {
  const { turn, all } = await chat(older);
  const before = all();
  expect(before).toMatch(/line \d+\nOmega works\n› input$/u);
  for (let time = 0; time < 6; time += 1) {
    await turn(true);
    expect(all()).toMatch(/^view 0\n[\s\S]*view 15$/u);
    await turn(false);
    expect(all()).toBe(before);
  }
});
