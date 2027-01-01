import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Terminal } from "@xterm/headless";
import xterm from "@xterm/headless";
import { afterAll, describe, expect, it, vi } from "vitest";

/** Ink draws nothing between frames when it believes it runs in CI (read once, at its import), so that is switched off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { render, Text } from "ink";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** A terminal that keeps what each frame wrote. Above the frame stand rows of the chat that must never change. */
class Screen extends EventEmitter {
  readonly isTTY = true;
  readonly writes: string[] = [];
  readonly terminal: Terminal;

  constructor(
    readonly columns = 60,
    readonly rows = 24,
  ) {
    super();
    this.terminal = new xterm.Terminal({
      cols: columns,
      rows,
      scrollback: 5_000,
      allowProposedApi: true,
      convertEol: true,
    });
  }

  write = (data: string): boolean => {
    this.writes.push(data);
    this.terminal.write(data);
    return true;
  };

  async lines(): Promise<string[]> {
    await new Promise<void>((resolve) => {
      this.terminal.write("", resolve);
    });
    const buffer = this.terminal.buffer.active;
    const all = Array.from(
      { length: buffer.length },
      (_, y) => buffer.getLine(y)?.translateToString(true) ?? "",
    );
    while (all.at(-1) === "") all.pop();
    return all;
  }
}

const frame = (lines: readonly string[]) => <Text>{lines.join("\n")}</Text>;

function mount(lines: readonly string[], screen = new Screen()) {
  const app = render(frame(lines), {
    stdout: screen as unknown as NodeJS.WriteStream,
    patchConsole: false,
    exitOnCtrlC: false,
    maxFps: 0,
  } as never);
  let last = lines.join("\n");
  return {
    screen,
    app,
    // A frame rests for three times as long as the last one took.
    show: async (next: readonly string[]) => {
      screen.writes.length = 0;
      app.rerender(frame(next));
      const isOther = last !== (last = next.join("\n"));
      while (isOther && screen.writes.length === 0)
        await new Promise((resolve) => setTimeout(resolve, 1));
      return screen.writes.join("");
    },
  };
}

const chat = Array.from({ length: 30 }, (_, index) => `chat ${index}`);

describe("a frame of which some rows changed", () => {
  it("writes the new row only, and none that has settled", async () => {
    const box = ["", "────────", "❯ Ask anything", "────────", "  asks first"];
    const text = (count: number) =>
      Array.from({ length: count }, (_, index) => `answer row ${index}`);
    const { screen, app, show } = mount([...text(3), ...box]);
    for (let count = 4; count <= 12; count += 1) {
      const written = await show([...text(count), ...box]);
      expect(written).toContain(`answer row ${count - 1}`);
      expect(written).not.toContain(`answer row ${count - 2}`);
      expect(written).not.toContain("Ask anything");
      expect(await screen.lines()).toEqual([...text(count), ...box]);
    }
    // The answer is higher than its place now: its first rows go, new ones come at the end.
    for (let from = 1; from <= 5; from += 1) {
      const written = await show([`${from} earlier lines`, ...text(12 + from).slice(from), ...box]);
      expect(written).toContain(`answer row ${11 + from}`);
      expect(written).not.toContain(`answer row ${10 + from}`);
      expect(written).not.toContain("Ask anything");
      expect(await screen.lines()).toEqual([
        `${from} earlier lines`,
        ...text(12 + from).slice(from),
        ...box,
      ]);
    }
    app.unmount();
  });

  it("leaves the same screen as a whole frame, whatever changes, and the chat above it", async () => {
    // The same numbers in every run.
    let seed = 7;
    const random = (most: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % most;
    };
    const screen = new Screen(60, 24);
    screen.write(chat.map((row) => `${row}\r\n`).join(""));
    let lines = ["a", "b"];
    const { app, show } = mount(lines, screen);
    const words = [
      "",
      "x",
      "same",
      "\u001B[1mbold\u001B[22m row",
      "漢字 and more",
      "row of words",
      "\u001B[31mred\u001B[39m",
      "👩‍👩‍👧 family",
      "z".repeat(60),
    ];
    for (let step = 0; step < 400; step += 1) {
      const next = [...lines];
      for (let change = 0; change <= random(4); change += 1) {
        const at = random(next.length + 1);
        const kind = random(3);
        if (kind === 0 && next.length < 20)
          next.splice(
            at,
            0,
            ...Array.from({ length: 1 + random(3) }, () => words[random(words.length)]!),
          );
        else if (kind === 1 && next.length > 3)
          next.splice(Math.min(at, next.length - 2), 1 + random(2));
        else
          next[Math.min(at, next.length - 1)] =
            `${words[random(words.length)]!}`.slice(0, 40) + String(random(9));
      }
      lines = next.slice(0, 21).map((line) => (line.trim() === "" ? "" : line));
      if (lines.at(-1) === "") lines[lines.length - 1] = "end";
      if (lines[0] === "") lines[0] = "begin";
      await show(lines);
      const whole = new Screen(60, 24);
      whole.write(chat.map((row) => `${row}\r\n`).join(""));
      const again = mount(lines, whole);
      const expected = await whole.lines();
      again.app.unmount();
      const shown = await screen.lines();
      expect(shown.slice(-lines.length)).toEqual(expected.slice(-lines.length));
      expect(shown.slice(0, 30)).toEqual(chat);
      expect(shown.length).toBe(30 + lines.length);
    }
    app.unmount();
  }, 30_000);

  it("writes the whole frame while a row of it is wider than the window has become", async () => {
    const { default: logUpdate } = await import(
      pathToFileURL(
        path.join(path.dirname(createRequire(import.meta.url).resolve("ink")), "log-update.js"),
      ).href
    );
    const screen = new Screen(60, 24);
    const log = logUpdate.create(screen);
    const wide = "w".repeat(50);
    const written = (last: string): string => {
      screen.writes.length = 0;
      log(`${wide}\n${last}\n`);
      return screen.writes.join("");
    };
    written("one");
    expect(written("two")).not.toContain(wide);
    (screen as { columns: number }).columns = 40;
    screen.terminal.resize(40, 24);
    log.resized(40);
    written("three");
    expect(written("four")).toContain(wide);
  });

  it("writes the whole frame again about once a second, for rows that something else wrote over", async () => {
    const now = vi.spyOn(performance, "now");
    try {
      let time = 100_000;
      now.mockImplementation(() => time);
      const { app, show } = mount(["one", "two", "three"]);
      expect(await show(["one", "two", "four"])).not.toContain("one");
      time += 901;
      expect(await show(["one", "two", "five"])).toContain("one");
      expect(await show(["one", "two", "six"])).not.toContain("one");
      app.unmount();
    } finally {
      now.mockRestore();
    }
  });
});
