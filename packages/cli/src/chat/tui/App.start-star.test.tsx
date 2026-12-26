import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Ink reads both once: whether it runs in CI, where it paints nothing, and whether this terminal folds its rows when it becomes narrower. */
const saved = vi.hoisted(() => {
  const before = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
    KITTY_WINDOW_ID: process.env.KITTY_WINDOW_ID,
    TMUX: process.env.TMUX,
  };
  Object.assign(process.env, {
    CI: "false",
    CONTINUOUS_INTEGRATION: "false",
    KITTY_WINDOW_ID: "1",
  });
  delete process.env.TMUX;
  return before;
});

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import { TRUSTED_FROM_NOW_ON } from "../trust-answer-kept.js";
import { ChatApp } from "./App.js";
import { forgetStar } from "./components/StartStar.js";
import { createMockTuiController } from "./mock-controller.js";
import { createStar, STAR_CELLS, STAR_RESTS_AT, type StarSize } from "./start-star.js";
import { setTuiColourDepth, tuiColourDepth } from "./theme.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

/** A window: all that Ink writes goes to a terminal without a screen, which folds its rows as a real one does. */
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
      scrollback: 5000,
      allowProposedApi: true,
      convertEol: true,
    });
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
  private unseen: { readonly columns: number; readonly rows: number } | undefined;
  /** The window has another size, and the program has not heard of it yet. */
  resize(columns: number, rows: number): void {
    this.terminal.resize(columns, rows);
    this.unseen = { columns, rows };
    setTimeout(() => this._refreshSize(), 300);
  }
  _refreshSize(): void {
    if (this.unseen === undefined) return;
    Object.assign(this, this.unseen);
    this.unseen = undefined;
    this.emit("resize");
  }
  /** Every row, also those that went out at the top. */
  all(): string[] {
    const { active } = this.terminal.buffer;
    return Array.from(
      { length: active.length },
      (_, row) => active.getLine(row)?.translateToString(true) ?? "",
    );
  }
}

class Keys extends EventEmitter {
  readonly isTTY = true;
  private pending: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const chunk = this.pending;
    this.pending = null;
    return chunk;
  }
  press(chunk: string): void {
    this.pending = chunk;
    this.emit("readable");
  }
}

const STATUS = { model: "stand-in", branch: "main" } as unknown as Parameters<
  typeof ChatApp
>[0]["initialStatus"];
const NEWS = [
  "You always see what runs and what Omega may do",
  "Down lists what runs, with a line to stop it",
  "In many terminals a named file is a link",
];
const STAR = /[▖▗▘▙▚▛▜▝▞▟▀▄▌▐█\u{1fb00}-\u{1fb3b}]/u;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** The star of this size at rest, sign by sign. */
const atRest = (size: StarSize): readonly string[] =>
  createStar({ isLight: false, signs: "sixths", colours: "all", size })
    .at(STAR_RESTS_AT)
    .map((row) => row.replace(/\u001b\[[\d;]*m/gu, "").trimEnd());
/** What stands in its place. */
const inItsPlace = (rows: readonly string[], size: StarSize): readonly string[] =>
  rows
    .slice(0, STAR_CELLS[size].rows)
    .map((row) => [...row].slice(0, STAR_CELLS[size].columns).join("").trimEnd());
const starRows = (rows: readonly string[]): number => rows.filter((row) => STAR.test(row)).length;
/** The place of the last one of which this is true. */
const lastAt = (all: readonly string[], is: (one: string) => boolean): number =>
  all.map(is).lastIndexOf(true);
const boxAt = (rows: readonly string[]): number => lastAt(rows, (row) => row.startsWith("❯"));

const cleanups: (() => void)[] = [];
const depth = tuiColourDepth();
beforeEach(() => {
  forgetStar();
  setTuiColourDepth("truecolor");
});
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));
afterAll(() => {
  setTuiColourDepth(depth);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The first start after an update, in a window of this size, in the middle of the motion. */
async function start(columns: number, rows: number) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-star-"));
  writeFileSync(
    path.join(home, "chat-input-history.jsonl"),
    `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", text: "hello" })}\n`,
  );
  const window = new Window(columns, rows),
    keys = new Keys();
  let handlers: TuiEventHandlers | undefined;
  const base = createMockTuiController({ schedule: () => {} });
  const controller = {
    ...base,
    start(h: TuiEventHandlers) {
      handlers = h;
      base.start(h);
    },
  };
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      workspaceRoot={home}
      version="1.14.2"
      news={NEWS}
      show="arrives"
      env={{
        OMEGA_HOME: home,
        HOME: home,
        TERM: "xterm-kitty",
        COLORTERM: "truecolor",
        LANG: "en_US.UTF-8",
      }}
    />,
    {
      stdout: window as unknown as NodeJS.WriteStream,
      stderr: window as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    window.terminal.dispose();
    rmSync(home, { recursive: true, force: true });
  });
  await vi.waitFor(() => expect(starRows(window.all())).toBeGreaterThan(3), { timeout: 8_000 });
  await pause(1_200);
  return {
    window,
    keys,
    say: (message: TuiMessage) => handlers!.onMessage(message),
    above: () => window.terminal.buffer.active.baseY,
  };
}

describe("the star that moves above the message box", () => {
  it.each([
    [100, 30, "large"],
    [100, 29, "small"],
    [80, 21, "small"],
    [60, 21, "small"],
  ] as const)(
    "leaves nothing above a window of %i by %i, and stands there once",
    async (columns, rows, size) => {
      const { window, keys, above } = await start(columns, rows);
      const moving = window.all();
      expect(above()).toBe(0);
      // What is as high as the window would push its first row out with every picture: one row stays free.
      expect(lastAt(moving, (row) => row !== "") + 1).toBeLessThan(rows);
      expect(moving.filter((row) => row.includes("Omega 1.14.2"))).toHaveLength(1);
      keys.press("h");
      await vi.waitFor(() => expect(window.all().some((row) => row.startsWith("❯ h"))).toBe(true), {
        timeout: 8_000,
      });
      expect(above()).toBe(0);
      expect(window.all().filter((row) => row.includes("Omega 1.14.2"))).toHaveLength(1);
      await vi.waitFor(() => expect(inItsPlace(window.all(), size)).toEqual(atRest(size)), {
        timeout: 8_000,
      });
    },
    30_000,
  );

  it("has the answer about trust below it at once, and the message box stays in its row when the star rests", async () => {
    const { window, keys, say } = await start(80, 24);
    say({ id: "trust-1", role: "system", text: TRUSTED_FROM_NOW_ON });
    await vi.waitFor(() => expect(window.all().join("\n")).toContain(TRUSTED_FROM_NOW_ON), {
      timeout: 2_000,
    });
    const box = boxAt(window.all());
    keys.press("h");
    await vi.waitFor(() => expect(window.all().some((row) => row.startsWith("❯ h"))).toBe(true), {
      timeout: 8_000,
    });
    await pause(300);
    expect(boxAt(window.all())).toBe(box);
    expect(window.all().filter((row) => row.includes(TRUSTED_FROM_NOW_ON))).toHaveLength(1);
  }, 30_000);

  it("leaves one whole star when the window becomes narrower, also when the program hears of it late", async () => {
    const { window, above } = await start(140, 45);
    window.resize(90, 45);
    await vi.waitFor(() => expect(window.columns).toBe(90), { timeout: 8_000 });
    await pause(1_000);
    const rows = window.all();
    expect(above()).toBe(0);
    expect(rows.filter((row) => row.includes("Omega 1.14.2"))).toHaveLength(1);
    expect(inItsPlace(rows, "small")).toEqual(atRest("small"));
  }, 30_000);
});
