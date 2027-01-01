import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAR_CELLS } from "../start-star.js";
import { defaultTuiTheme } from "../theme.js";
import { ALL_NEWS } from "../whats-new.js";
import { Branding, type StartPicture } from "./Branding.js";
import { forgetStar } from "./StartStar.js";

/** Colours are drawn here too: chalk asks for them once, when it is loaded. */
vi.hoisted(() => {
  process.env["FORCE_COLOR"] = "3";
});

const LOOK = { isLight: false, signs: "quarters", colours: "all", ground: [28, 28, 28] } as const;
const NEWS = [
  "You always see what runs and what Omega may do",
  "Down lists what runs, with a line to stop it",
  "In many terminals a named file is a link",
];
const SAFETY = "It asks before it edits files or runs a risky command.";
const picture = (more: Partial<StartPicture> = {}): StartPicture => ({
  look: LOOK,
  phase: "moves",
  version: "1.14.2",
  rows: 24,
  ...more,
});
const start = (
  more: Partial<StartPicture> = {},
  props: Partial<Parameters<typeof Branding>[0]> = {},
) => (
  <Branding
    theme={defaultTuiTheme}
    cwd="/work/shop"
    branch="main"
    columns={80}
    news={NEWS}
    safetyComes
    picture={picture(more)}
    {...props}
  />
);
const rowsOf = (frame: string | undefined): readonly string[] =>
  (frame ?? "").replace(/\u001b\[[\d;]*m/gu, "").split("\n");
const words = (frame: string | undefined): readonly string[] =>
  rowsOf(frame).map((row) => row.slice(32).trimEnd());
const star = (frame: string | undefined): string =>
  rowsOf(frame)
    .map((row) => row.slice(0, 29))
    .join("\n");
const tick = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
/** React does part of its work between two timers: long enough for that and for the picture that follows. */
const settle = async (): Promise<void> => {
  for (let step = 0; step < 6; step++) await tick(20);
};

beforeEach(() => {
  forgetStar();
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the star beside the first words", () => {
  it("that rests leaves its words as they are while a card needs its rows, also in the tree that comes after the first screen", async () => {
    const named = (frame: string | undefined): string | undefined =>
      /(?:\u001b\[[\d;]*m)*Omega/u.exec(frame ?? "")?.[0];
    const resting = { phase: "printed" } as const;
    const ui = render(start(resting));
    await settle();
    const awake = named(ui.lastFrame());
    expect(awake).toContain("\u001b[1m");
    ui.rerender(start({ ...resting, phase: "away" }));
    await settle();
    expect(star(ui.lastFrame()).trim()).toBe("");
    expect(named(ui.lastFrame())).toBe(awake);
    ui.unmount();
    expect(named(render(start({ ...resting, phase: "away" })).lastFrame())).toBe(awake);
  });

  it("leaves name, folder, level and all news beside it at 80 columns, each in its own row, from the first picture on", async () => {
    const ui = render(start({}, { safety: SAFETY }));
    const first = words(ui.frames[0]);
    expect(first.filter((row) => row !== "")).toEqual([
      "Omega v1.14.2 · Future AGI",
      "shop (main)",
      "It asks before it edits files or runs a",
      "risky command.",
      "New",
      ...NEWS.map((line) => `  ${line}`),
      ALL_NEWS,
    ]);
    expect(rowsOf(ui.frames[0])).toHaveLength(STAR_CELLS.small.rows);
    await tick(8000);
    expect(words(ui.lastFrame())).toEqual(first);
  });

  it("keeps every word in its place when the line about safety comes", async () => {
    const ui = render(start());
    const before = words(ui.lastFrame());
    ui.rerender(start({}, { safety: SAFETY }));
    await tick(10);
    const after = words(ui.lastFrame());
    expect(
      after.map((row, index) => (/edits files|^risky command/u.test(row) ? before[index] : row)),
    ).toEqual(before);
    expect(after.join("\n")).toContain("It asks before it edits files");
  });

  it("keeps every word in its place when the sentence about usage data comes, and is no higher with it", async () => {
    const notice =
      "It sends usage and crash data, no text or files.\nTo stop that, in a terminal: omega telemetry off";
    for (const news of [[], NEWS]) {
      forgetStar();
      const ui = render(start({}, { safety: SAFETY, news }));
      const at = (): number => words(ui.lastFrame()).findIndex((row) => row.startsWith("Omega v1.14.2"));
      const before = at();
      ui.rerender(start({}, { safety: SAFETY, news, notice }));
      await tick(10);
      expect(at()).toBe(before);
      expect(rowsOf(ui.lastFrame())).toHaveLength(STAR_CELLS.small.rows);
      expect(words(ui.lastFrame()).slice(-2)).toEqual(notice.split("\n"));
      ui.unmount();
    }
  });

  it("is no higher with that sentence and the usual line about safety, in every width where both stand beside it", async () => {
    const usual =
      "It asks before it edits files and before most commands that change or send something.";
    for (const columns of [60, 66, 70, 79, 80, 120]) {
      forgetStar();
      const ui = render(
        start(
          {},
          {
            columns,
            safety: usual,
            news: [],
            notice:
              "It sends usage and crash data, no text or files.\nTo stop that, in a terminal: omega telemetry off",
          },
        ),
      );
      await tick(10);
      expect([columns, rowsOf(ui.lastFrame()).length]).toEqual([columns, STAR_CELLS.small.rows]);
      ui.unmount();
    }
  });

  it("moves, rests after seven seconds, and arms no timer afterwards", async () => {
    const ui = render(start());
    await tick(1000);
    const early = star(ui.lastFrame());
    await tick(1500);
    expect(star(ui.lastFrame())).not.toBe(early);
    await tick(6000);
    await settle();
    const rest = star(ui.lastFrame());
    expect(vi.getTimerCount()).toBe(0);
    const count = ui.frames.length;
    await tick(60_000);
    expect(ui.frames).toHaveLength(count);
    expect(star(ui.lastFrame())).toBe(rest);
  });

  it("leaves out the pictures that a busy terminal has no time for and moves on, and rests where one stays behind", async () => {
    const ui = render(start());
    let behind = 0;
    Object.defineProperty(ui.stdout, "writableLength", { get: () => behind });
    await tick(1000);
    const before = star(ui.lastFrame());
    behind = 5_000;
    await tick(500);
    expect(star(ui.lastFrame()), "nothing piles up").toBe(before);
    behind = 0;
    await tick(1000);
    const later = star(ui.lastFrame());
    expect(later).not.toBe(before);
    await tick(500);
    expect(star(ui.lastFrame()), "it still moves").not.toBe(later);
    behind = 5_000;
    await tick(1500);
    behind = 0;
    await settle();
    expect(vi.getTimerCount(), "a second behind: too slow for a star that moves").toBe(0);
  });

  it("stands still at once when a key is pressed, in its place of rest", async () => {
    const still = render(start({ phase: "rests" }));
    await tick(100);
    const rest = star(still.lastFrame());
    still.unmount();
    forgetStar();
    const ui = render(start());
    await tick(900);
    expect(star(ui.lastFrame())).not.toBe(rest);
    ui.stdin.write("h");
    await settle();
    expect(star(ui.lastFrame())).toBe(rest);
    expect(vi.getTimerCount()).toBe(0);
    // The chat that takes the place of the first screen does not begin again.
    ui.unmount();
    const next = render(start());
    await tick(900);
    expect(star(next.lastFrame())).toBe(rest);
  });

  it("stands still at once when the window changes its size, whole and without a piece of the larger star beside it", async () => {
    const wide = (columns: number) => start({ rows: 40 }, { columns, safety: SAFETY });
    const small = render(start({ rows: 40, phase: "rests" }, { columns: 90, safety: SAFETY }));
    await tick(100);
    const expected = rowsOf(small.lastFrame());
    small.unmount();
    forgetStar();
    const ui = render(wide(140));
    await tick(2500);
    expect(rowsOf(ui.lastFrame())).toHaveLength(STAR_CELLS.large.rows);
    ui.stdout.emit("resize");
    ui.rerender(wide(90));
    await tick(400); // Ink waits a moment too, before it draws for the new size
    expect(vi.getTimerCount()).toBe(0);
    expect(rowsOf(ui.lastFrame())).toEqual(expected);
  });

  it("waits on the first screen without a timer, and goes on from there in the chat", async () => {
    const first = render(start({ phase: "waits" }));
    await tick(100);
    const waiting = star(first.lastFrame());
    expect(vi.getTimerCount()).toBe(0);
    first.unmount();
    const chat = render(start());
    expect(star(chat.frames[0])).toBe(waiting);
  });

  it("is printed whole and at rest for the scrollback, whatever it did before", async () => {
    const still = render(start({ phase: "rests" }));
    await tick(100);
    const rest = star(still.lastFrame());
    still.unmount();
    forgetStar();
    render(start()).unmount();
    expect(star(render(start({ phase: "printed" })).frames[0])).toBe(rest);
  });

  it("is a line drawing without colour, and gives way to the words in a small window", async () => {
    const ui = render(start({ look: "drawing", phase: "rests" }));
    await tick(100);
    expect(ui.lastFrame()).not.toContain("\u001b[48;");
    expect(star(ui.lastFrame())).toMatch(/[\u2801-\u28ff]/u);
    for (const [columns, rows] of [
      [59, 50],
      [80, 20],
    ] as const) {
      const small = rowsOf(render(start({ rows }, { columns })).lastFrame());
      expect(small[0]!.trim()).toBe("Omega in shop, main");
      expect(small.join("\n")).not.toMatch(/[\u2580-\u28ff]/u);
    }
  });
});
