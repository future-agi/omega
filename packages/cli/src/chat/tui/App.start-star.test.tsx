import { messageBoxAt } from "./message-box.test-helper.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { starEdge } from "./components/Branding.js";
import { rowsAboveStart } from "./start-picture.js";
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
  /** The window has another size, and the program has not heard of it yet. What was written before stands in it by then. */
  resize(columns: number, rows: number): void {
    this.terminal.write("", () => {
      this.terminal.resize(columns, rows);
      this.unseen = { columns, rows };
      setTimeout(() => this._refreshSize(), 300);
    });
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
/** Not the half rows above and below a surface. */
const starRows = (rows: readonly string[]): number =>
  rows.filter((row) => STAR.test(row) && !/^ *(?:▄+|▀+) *$/u.test(row)).length;
/** The place of the last one of which this is true. */
const lastAt = (all: readonly string[], is: (one: string) => boolean): number =>
  all.map(is).lastIndexOf(true);
const boxAt = (rows: readonly string[]): number => messageBoxAt(rows);
/** A sign of the star can be two characters of a string. */
const cellsBefore = (row: string, words: string): number => [...row.slice(0, row.indexOf(words))].length;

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
async function start(
  columns: number,
  rows: number,
  {
    more = {},
    hasStar = true,
    atBottom = false,
    status = {},
  }: {
    readonly more?: Readonly<Record<string, string>>;
    readonly hasStar?: boolean;
    readonly atBottom?: boolean;
    readonly status?: object;
  } = {},
) {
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
      initialStatus={{ ...STATUS, ...status }}
      workspaceRoot={home}
      version="1.14.2"
      news={NEWS}
      show="arrives"
      fullscreen={atBottom}
      env={{
        OMEGA_HOME: home,
        HOME: home,
        TERM: "xterm-kitty",
        COLORTERM: "truecolor",
        LANG: "en_US.UTF-8",
        ...more,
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
  await vi.waitFor(
    () => expect(hasStar ? starRows(window.all()) > 3 : boxAt(window.all()) > 0).toBe(true),
    { timeout: 8_000 },
  );
  await pause(1_200);
  return {
    window,
    home,
    keys,
    say: (message: TuiMessage) => handlers!.onMessage(message),
    above: () => window.terminal.buffer.active.baseY,
  };
}

describe("the row with the model beside the star", () => {
  it.each([
    ["no model yet", "while no account is connected", { model: "echo", keylessFallback: true }],
    ["Opus 5.6", "once a model answers", { model: "claude-opus-5-6" }],
    ["", "before it is known", { model: "echo" }],
  ])("says '%s' %s", async (says, _when, status) => {
    const { window } = await start(120, 34, { atBottom: true, status });
    // Whose it is, an empty row, what answers, where it works.
    const at = window.all().findIndex((line) => line.includes("Future AGI"));
    expect(at).toBeGreaterThan(0);
    const from = cellsBefore(window.all()[at]!, "Future AGI");
    const row = (below: number) => [...window.all()[at + below]!].slice(from).join("").trim();
    await vi.waitFor(() => expect([row(1), row(2)]).toEqual(["", says]), { timeout: 5_000 });
    expect(row(3)).toMatch(/^omega-star-.* \(main\)$/u);
  }, 30_000);
});

describe("the star that moves above the message box", () => {
  it.each([
    [100, 34, "large"],
    [100, 30, "small"],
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
      expect(moving.filter((row) => row.includes("Omega v1.14.2"))).toHaveLength(1);
      keys.press("h");
      await vi.waitFor(() => expect(window.all().some((row) => /^ *❯ h/u.test(row))).toBe(true), {
        timeout: 8_000,
      });
      expect(above()).toBe(0);
      expect(window.all().filter((row) => row.includes("Omega v1.14.2"))).toHaveLength(1);
      await vi.waitFor(
        () =>
          expect(
            inItsPlace(
              window.all().map((row) => row.slice(starEdge(size, columns))),
              size,
            ),
          ).toEqual(atRest(size)),
        {
          timeout: 8_000,
        },
      );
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
    await vi.waitFor(() => expect(window.all().some((row) => /^ *❯ h/u.test(row))).toBe(true), {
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
    expect(rows.filter((row) => row.includes("Omega v1.14.2"))).toHaveLength(1);
    expect(inItsPlace(rows.map((row) => row.slice(starEdge("small", 90))), "small")).toEqual(atRest("small"));
  }, 30_000);
});

describe("the start with the message box at the bottom", () => {
  /** What stands in the place of the star. */
  const placeOfStar = (all: readonly string[], columns: number, rows: number, size: StarSize) => {
    const top = rowsAboveStart(size, columns, rows),
      left = starEdge(size, columns);
    return all.slice(top, top + STAR_CELLS[size].rows).map((row) =>
      [...row]
        .slice(left, left + STAR_CELLS[size].columns)
        .join("")
        .trimEnd(),
    );
  };
  const cellOf = (all: readonly string[], words: string): readonly [number, number] => {
    const row = all.findIndex((one) => one.includes(words));
    return [row, row < 0 ? -1 : [...all[row]!.slice(0, all[row]!.indexOf(words))].length];
  };

  it.each([
    [200, 50, "large"],
    [150, 40, "large"],
    [120, 34, "large"],
    [80, 24, "small"],
  ] as const)(
    "stands in its rows of a window of %i by %i until somebody speaks, and leaves with the first words",
    async (columns, rows, size) => {
      const { window, keys, say, above } = await start(columns, rows, { atBottom: true });
      keys.press("h");
      await vi.waitFor(
        () => expect(placeOfStar(window.all(), columns, rows, size)).toEqual(atRest(size)),
        {
          timeout: 8_000,
        },
      );
      const before = window.all();
      expect(above()).toBe(0);
      expect(before).toHaveLength(rows);
      expect(before.filter((row) => row.includes("Omega v1.14.2"))).toHaveLength(1);
      // The words stand at the middle of the star.
      const [from, at] = [rowsAboveStart(size, columns, rows), cellOf(before, "Omega v1.14.2")[0]];
      expect(at).toBeGreaterThanOrEqual(from);
      expect(at).toBeLessThan(from + STAR_CELLS[size].rows / 2);
      expect(boxAt(before)).toBeGreaterThan(rows - 6);

      say({ id: "u1", role: "user", text: "hello" });
      await vi.waitFor(() => expect(window.all().join("\n")).toMatch(/❯ hello/u), {
        timeout: 8_000,
      });
      const after = window.all();
      expect(boxAt(after)).toBe(boxAt(before));
      expect(starRows(after.slice(0, boxAt(after) - 2))).toBeLessThanOrEqual(2); // the edges of what was said
      // The chat begins at the top of the window, below its first line.
      expect(cellOf(after, "Omega v1.14.2")[0]).toBeLessThanOrEqual(1);
      expect(cellOf(after, "hello")[0]).toBeLessThan(7);
      expect(after.join("\n")).not.toContain("You always see what runs"); // what is new belongs to the start
    },
    30_000,
  );

  it("gives its place to a list that needs its rows, and no word beside it moves", async () => {
    const { window, keys } = await start(80, 24, { atBottom: true });
    const before = window.all();
    expect(starRows(before)).toBeGreaterThan(8);
    keys.press("\u001b[B");
    await vi.waitFor(() => expect(window.all().join("\n")).toContain("All steps of this chat"), {
      timeout: 8_000,
    });
    const meanwhile = window.all();
    expect(placeOfStar(meanwhile, 80, 24, "small").slice(0, 4).join("").trim()).toBe("");
    for (const words of ["Omega v1.14.2", "omega-star-"])
      expect(cellOf(meanwhile, words)).toEqual(cellOf(before, words));
    keys.press("\u001b");
    await vi.waitFor(() => expect(starRows(window.all())).toBeGreaterThan(8), { timeout: 8_000 });
    expect(cellOf(window.all(), "Omega v1.14.2")).toEqual(cellOf(before, "Omega v1.14.2"));
  }, 30_000);

  it.each([
    [200, 50, "large"],
    [150, 40, "large"],
    [80, 24, "small"],
  ] as const)(
    "is never cut by the list of commands: whole or not there, in a window of %i by %i",
    async (columns, rows, size) => {
      const { window, keys } = await start(columns, rows, { atBottom: true });
      keys.press("/");
      await vi.waitFor(() => expect(window.all().join("\n")).toContain("Choose the AI model"), {
        timeout: 8_000,
      });
      await pause(400);
      const seen = placeOfStar(window.all(), columns, rows, size);
      if (size === "large") expect(seen.slice(0, 19)).toEqual(atRest(size).slice(0, 19));
      else expect(seen.slice(0, 3).join("").trim()).toBe("");
      keys.press("\u007f");
      await vi.waitFor(
        () => expect(placeOfStar(window.all(), columns, rows, size)).toEqual(atRest(size)),
        {
          timeout: 8_000,
        },
      );
    },
    30_000,
  );
});

describe("a new page of the chat", () => {
  it.each(
    ([[140, 42, "large"], [80, 24, "small"]] as const).flatMap((size) => (["/new", "/clear"] as const).map((command) => [...size, command] as const)),
  )("%i by %i: the %s star comes again after %s, moves, and leaves with the next words", async (columns, rows, size: StarSize, command) => {
    const { window, keys, say } = await start(columns, rows, { atBottom: true });
    const [top, left] = [rowsAboveStart(size, columns, rows), starEdge(size, columns)];
    const place = () =>
      window.all().slice(top, top + STAR_CELLS[size].rows).map((row) => [...row].slice(left, left + STAR_CELLS[size].columns).join("").trimEnd());
    keys.press("h");
    keys.press("\u007f");
    say({ id: "u1", role: "user", text: "hello" });
    say({ id: "a1", role: "assistant", text: "Hello." });
    await vi.waitFor(() => expect(window.all().join("\n")).toMatch(/✦ Hello\./u), { timeout: 8_000 });
    expect(place()).not.toEqual(atRest(size));

    for (const key of command) {
      keys.press(key);
      await pause(15);
    }
    await pause(200);
    keys.press("\r");
    // It moves: pictures that differ, and none of the chat before.
    const pictures = new Set<string>();
    await vi.waitFor(() => {
      pictures.add(place().join("\n"));
      expect(pictures.size).toBeGreaterThan(6);
    }, { timeout: 8_000, interval: 60 });
    expect(window.all().join("\n")).not.toContain("Hello.");
    expect(window.all().filter((row) => row.includes("Omega v1.14.2"))).toHaveLength(1);
    // A key ends the motion and stands in the box: nothing waits for the star.
    keys.press("x");
    await vi.waitFor(() => expect(window.all().some((row) => /^ *❯ x/u.test(row))).toBe(true), { timeout: 2_000 });
    await vi.waitFor(() => expect(place()).toEqual(atRest(size)), { timeout: 2_000 });
    // What was new at the start of the program is not new again.
    expect(window.all().join("\n")).not.toContain("You always see what runs");
    say({ id: "u2", role: "user", text: "and again" });
    await vi.waitFor(() => expect(window.all().join("\n")).toMatch(/❯ and again/u), { timeout: 8_000 });
    expect(place()).not.toEqual(atRest(size));
  }, 40_000);
});

describe("the first screen of a home that has not been told about usage data", () => {
  const more = {
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    OMEGA_POSTHOG_HOST: "http://127.0.0.1:9",
  };
  const told = (home: string): unknown =>
    (
      JSON.parse(readFileSync(path.join(home, "telemetry.json"), "utf8")) as Record<string, unknown>
    )["noticeShown"];
  const words = (rows: readonly string[]): string =>
    rows
      .map((row) => row.slice(STAR_CELLS.small.columns).trim())
      .join(" ")
      .replace(/\s+/gu, " ");

  it("says beside the star that it is sent and how to turn it off, and keeps that it was said", async () => {
    const { window, home, above } = await start(80, 24, { more });
    const rows = window.all();
    expect(words(rows)).toContain(
      "It sends usage and crash data, no text or files. To stop that, in a terminal: omega telemetry off",
    );
    expect(told(home)).toBe(true);
    expect(above()).toBe(0);
    expect(lastAt(rows, (row) => row !== "") + 1).toBeLessThan(24);
  }, 30_000);

  it.each([
    [70, 30],
    [70, 24],
    [60, 21],
  ])(
    "says it below the star where the news fill the place beside it, and the star stays, in a window of %i by %i",
    async (columns, rows) => {
      const { window, home } = await start(columns, rows, { more });
      expect(starRows(window.all())).toBeGreaterThan(8);
      expect(window.all().filter((row) => row.includes("Omega v1.14.2"))).toHaveLength(1);
      expect(window.all().join(" ").replace(/\s+/gu, " ")).toContain(
        "It sends usage and crash data, no text or files. To stop that, in a terminal: omega telemetry off",
      );
      expect(told(home)).toBe(true);
    },
    30_000,
  );

  it("says it below the first lines where there is no star", async () => {
    const { window, home } = await start(59, 24, { more, hasStar: false });
    expect(starRows(window.all())).toBe(0);
    expect(window.all().join(" ").replace(/\s+/gu, " ")).toContain(
      "It sends usage and crash data, no text or files. To stop that, in a terminal: omega telemetry off",
    );
    expect(told(home)).toBe(true);
  }, 30_000);

  it.each([{ OMEGA_TELEMETRY: "0" }, { DO_NOT_TRACK: "1" }, { OMEGA_POSTHOG_KEY: "" }])(
    "says nothing with %j",
    async (off) => {
      const { window } = await start(80, 24, { more: { ...more, ...off } });
      expect(window.all().join(" ")).not.toContain("usage and crash data");
    },
    30_000,
  );
});
