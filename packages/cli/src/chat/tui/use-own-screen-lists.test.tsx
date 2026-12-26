/** A view on the terminal's second screen: afterwards the chat stands on the first one as it was, and a list still keeps the input line in its place. */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
    TMUX: process.env.TMUX,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  process.env.TMUX = "fixture"; // a terminal that is known to wrap its rows in a narrower window, as this one does
  return saved;
});

import { Terminal } from "@xterm/headless";
import { Box, render, Static, Text } from "ink";
import { useOverTheChat } from "./use-over-the-chat.js";
import { useOwnScreen } from "./use-own-screen.js";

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

class Window extends EventEmitter {
  readonly isTTY = true;
  readonly terminal: Terminal;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 2_000,
      allowProposedApi: true,
      convertEol: true,
    });
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
  resize(columns: number, rows: number): void {
    this.terminal.resize(columns, rows);
    Object.assign(this, { columns, rows });
    this.emit("resize");
  }
  private lines(first: number, count: number): string[] {
    const { active } = this.terminal.buffer;
    return Array.from(
      { length: count },
      (_, row) => active.getLine(first + row)?.translateToString(true) ?? "",
    );
  }
  screen = (): string[] => this.lines(this.terminal.buffer.active.baseY, this.rows);
  /** The rows of the chat in the order they stand there, the past of the terminal included. */
  chat = (): string[] =>
    this.lines(0, this.terminal.buffer.active.length).filter((line) => /^row /u.test(line));
  /** Where the input stands, and how many of them there are. */
  inputs = (): number[] =>
    this.screen().flatMap((line, row) => (line.startsWith("> ") ? [row] : []));
}

interface Shown {
  readonly printed: number;
  readonly view: boolean;
  readonly list: number;
}

/** Rows of the chat, a list over the input when one is open, and a view as high as the window. */
function Chat({ printed, view, list, height }: Shown & { readonly height: number }) {
  const phase = useOwnScreen(view, { already: false });
  useOverTheChat(list > 0);
  return (
    <>
      <Static items={Array.from({ length: printed }, (_, row) => row + 1)}>
        {(row) => <Text key={row}>{`row ${row}.`}</Text>}
      </Static>
      {phase === "between" ? null : phase === "view" ? (
        <Box flexDirection="column">
          {Array.from({ length: height }, (_, row) => `view ${row + 1}`).map((line) => (
            <Text key={line}>{line}</Text>
          ))}
        </Box>
      ) : (
        <Box flexDirection="column">
          {Array.from({ length: list }, (_, row) => `list ${row + 1}`).map((line) => (
            <Text key={line}>{line}</Text>
          ))}
          <Text>{"-".repeat(20)}</Text>
          <Text>{"> write here"}</Text>
          <Text>{"-".repeat(20)}</Text>
        </Box>
      )}
    </>
  );
}

function chat(columns: number, rows: number) {
  const window = new Window(columns, rows);
  let shown: Shown = { printed: 40, view: false, list: 0 };
  const element = () => <Chat {...shown} height={window.rows - 1} />;
  const app = render(element(), {
    stdout: window as unknown as NodeJS.WriteStream,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  cleanups.push(() => {
    app.unmount();
    window.terminal.dispose();
  });
  const show = async (next: Partial<Shown>, wait = 80): Promise<void> => {
    shown = { ...shown, ...next };
    app.rerender(element());
    await pause(wait);
  };
  return { window, show };
}
const rowsUpTo = (last: number): string[] =>
  Array.from({ length: last }, (_, row) => `row ${row + 1}.`);

describe("a view on a screen of its own", () => {
  it("leaves no row behind, however often it is opened", async () => {
    const { window, show } = chat(60, 20);
    await pause(80);
    const before = window.screen();
    for (let round = 0; round < 4; round += 1) {
      await show({ view: true });
      expect(window.screen()[0]).toBe("view 1");
      await show({ view: false });
      expect(window.screen()).toEqual(before);
    }
    expect(window.chat()).toEqual(rowsUpTo(40));
  });

  it("a list after it stands over the chat as before it, and what came meanwhile is printed once", async () => {
    const { window, show } = chat(60, 20);
    await pause(80);
    const place = window.inputs();
    await show({ view: true });
    await show({ view: false });
    for (const printed of [40, 47]) {
      await show({ printed });
      await show({ list: 9 });
      expect(window.inputs()).toEqual(place);
      await show({ list: 0 });
      expect(window.inputs()).toEqual(place);
      expect(window.chat()).toEqual(rowsUpTo(printed));
    }
  });

  it("the window changes its size while it is open", async () => {
    const { window, show } = chat(60, 20);
    await pause(80);
    await show({ view: true });
    window.resize(50, 14);
    await show({}, 500);
    window.resize(60, 20);
    await show({}, 500);
    await show({ view: false }, 500);
    expect(window.inputs()).toHaveLength(1);
    await show({ list: 9 });
    await show({ list: 0 });
    expect(window.inputs()).toHaveLength(1);
    expect(window.chat()).toEqual(rowsUpTo(40));
  });

  it("opened in the moment after a change of the size it takes the chat's old frame along", async () => {
    const { window, show } = chat(60, 20);
    await pause(80);
    window.resize(60, 18);
    await show({ view: true }, 10);
    await pause(500);
    await show({ view: false }, 500);
    expect(window.inputs()).toHaveLength(1);
    expect(window.chat()).toEqual(rowsUpTo(40));
  });
});
