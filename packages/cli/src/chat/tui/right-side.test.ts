import {
  formatModelEffortPill,
  SWARM_BOARD_RING_CAPACITY,
  SwarmBoardRingBuffer,
} from "./team-feed.js";
import { TeamBoards } from "./team-boards.js";
import { jobsNow } from "./agent-groups.js";
import { stripVTControlCharacters } from "node:util";
import { cellWidth, countWideSigns } from "../cell-width.js";
import { Terminal } from "@xterm/headless";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Job, type JobsNow, madeUpJobs, sumOf } from "./agent-groups.js";
import type { MouseButtonEvent } from "./mouse.js";
import {
  fittedName,
  buildSideTree,
  collectSideBoardMessages,
  flattenSideTree,
  layOutSide,
  partitionSideTreeRoots,
  SIDE_PREVIOUS_AGENTS_KEY,
  paintSide,
  RightSide,
  type SideLayout,
  type SideNow,
  sideRoom,
} from "./right-side.js";
import type { TeamHelper } from "./team-rows.js";
import { defaultTuiTheme, plainTuiTheme } from "./theme.js";

/** The rows as they are read, without colours: what a terminal shows of them. */
async function read(rows: readonly string[], columns: number): Promise<readonly string[]> {
  const terminal = new Terminal({ cols: columns, rows: rows.length, allowProposedApi: true });
  await new Promise<void>((done) => terminal.write(rows.join("\r\n"), done));
  const shown = rows.map(
    (_, at) => terminal.buffer.active.getLine(at)?.translateToString(true) ?? "",
  );
  terminal.dispose();
  return shown;
}

async function shown(
  jobs: JobsNow,
  [columns, rows]: readonly [number, number],
  open?: Job,
  before?: SideLayout["kept"],
): Promise<readonly string[]> {
  const room = sideRoom(columns, rows)!;
  const { rows: list } = layOutSide(jobs, { columns: room.columns, rows }, open?.open, before);
  expect(list.length).toBeLessThanOrEqual(rows);
  const all = await read(paintSide(list, room, rows, defaultTuiTheme), columns);
  // Two free columns before the words, and the last ones of the window stay empty.
  for (const row of all) expect(row.slice(0, room.from + 2).trim()).toBe("");
  return all.map((row) => row.slice(room.from + 2).trimEnd());
}

const text = (rows: readonly string[]): string => rows.join("\n").trim();
const only = (jobs: readonly Job[]): JobsNow => ({ version: 1, jobs, sum: sumOf(jobs) });

describe("what stands at the right", () => {
  it("two swarms, a workflow and a command: every agent and step by name with tokens", async () => {
    const out = text(await shown(madeUpJobs("two swarms"), [200, 50]));
    expect(out).toContain("2 swarms, 1 workflow\n13 agents working");
    expect(out).toMatch(/checkout +1\/5 done/u);
    expect(out).toMatch(/mail +Reading mail\.js +21k/u);
    expect(out).toMatch(/tests +.*done/u);
    expect(out).toMatch(/languages +1\/12 done/u);
    // All 12 agents shown individually (PARTS_FROM = 25), never collapsed into anonymous lumps.
    expect(out).toMatch(/polish +Reading pl\.json +21k/u);
    expect(out).toMatch(/spanish +Reading es\.json +21k/u);
    expect(out).not.toContain("1 done");
    expect(out).toMatch(/release check +2\/5 steps/u);
    expect(out).toMatch(/npm start +running/u);
  });

  it("whoever does a finished part once more stands among those who work", async () => {
    const [, languages] = madeUpJobs("two swarms").jobs;
    const agents = [...languages!.agents()];
    const busy = agents.find(({ end, queued }) => end === undefined && queued !== true)!;
    // The one that was done is at work again: jobs counts its part as done, and it as one who works.
    const now = agents.map((one) =>
      one.end === undefined ? one : { ...busy, id: one.id, name: one.name },
    );
    const numbers = { ...languages!.numbers, again: 1 };
    expect(numbers).toMatchObject({ all: 12, working: 8, waiting: 3, done: 1 });
    const swarm = { ...languages!, numbers, agents: () => [...now].reverse() };
    const rows = await shown(only([swarm]), [200, 50]);
    expect(rows.join("\n")).toContain("1 of 12 done");
    expect(rows.filter((row) => row.includes("Reading"))).toHaveLength(9);

    const { endedAt: _endedAt, steps: _steps, parts: _parts, ...one } = swarm;
    const alone: Job = {
      ...one,
      kind: "agent",
      numbers: { ...numbers, all: 1, working: 0, waiting: 0, done: 1 },
      now: { who: "polish", does: "Reading pl.json" },
    };
    expect(text(await shown(only([alone]), [200, 50]))).toContain("Reading pl.json");
  });

  it("a large swarm shows who needs you, its parts, and how many failed", async () => {
    const out = text(await shown(madeUpJobs("300"), [200, 50]));
    expect(out).toContain("1 swarm\n31 agents working");
    expect(out).toMatch(/whole shop +187\/300 done/u);
    expect(out).toMatch(/rates +.*needs you/u);
    expect(out).toMatch(/safety +58 of 80 done/u);
    expect(out).toMatch(/prices +9 of 20 done/u);
    expect(out).toContain("  3 failed");
    expect(out).toMatch(/npm start +running/u);
  });

  it("a single plan shows title, progress bar, and all steps, staying populated when opened", async () => {
    const plan = madeUpJobs("plan");
    const closed = text(await shown(plan, [221, 61]));
    expect(closed).toContain("create the game");
    expect(closed).toMatch(/2 of 5 steps +━+/u);
    expect(closed).toMatch(/Write the game +Reading map\.js/u);
    expect(closed).toMatch(/Bring it together +waiting/u);
    const opened = text(await shown(plan, [221, 61], plan.jobs[0]));
    expect(opened).toContain("❯ create the game");
    expect(opened).toMatch(/Write the game +Reading map\.js/u);
  });

  it("when all have ended it says so, and who failed stands first", async () => {
    const rows = text(await shown(madeUpJobs("all done"), [200, 50]));
    expect(rows).toContain("2 swarms, 1 workflow\nall ended\n");
    expect(rows).toMatch(/languages +11\/12 done\n {2}greek +.*failed/u);
  });

  it("has no room below 200 columns and 30 rows, and never takes the last column", () => {
    expect(sideRoom(199, 61)).toBeUndefined();
    expect(sideRoom(221, 29)).toBeUndefined();
    expect(sideRoom(200, 50)).toEqual({ from: 151, columns: 48 });
    expect(sideRoom(221, 61)).toEqual({ from: 172, columns: 48 });
    expect(sideRoom(260, 60)).toEqual({ from: 197, columns: 48 });
    expect(sideRoom(400, 60)).toEqual({ from: 267, columns: 48 });
  });

  it("in a low window every job keeps its row, and more than have room are counted", async () => {
    const jobs = madeUpJobs("two swarms");
    const low = await shown(jobs, [200, 30]);
    expect(text(low)).toMatch(/checkout[^]*languages[^]*release check[^]*npm start/u);
    expect(text(low)).toMatch(/\n {2}\d more working\n/u);
    expect(low.at(-1)).toBe("");
    const many = Array.from({ length: 40 }, (_, at) => ({
      ...jobs.jobs[at % 3]!,
      id: `job ${at}`,
      name: `job ${at}`,
    }));
    const crowded = await shown(only(many), [200, 30]);
    expect(crowded.filter((row) => row.startsWith("job "))).toHaveLength(24);
    expect(text(crowded)).toMatch(/\nand 16 more$/u);
  });
});

describe("names and what they do", () => {
  it("keeps whole words, and the number that tells two agents apart", () => {
    expect(fittedName("price check 12", 14)).toBe("price check 12");
    expect(fittedName("look at the price check 12", 14)).toBe("look 12");
    expect(fittedName("look at the price check 13", 14)).toBe("look 13");
    expect(fittedName("security", 14)).toBe("security");
  });

  it("no name can write into the terminal, end its row or turn the direction round", async () => {
    const [checkout] = madeUpJobs("two swarms").jobs;
    const bad = { ...checkout!, name: "a\u001B[2J\u001B[1;1Hb\nc\u202Ed \u276F e" };
    const room = sideRoom(221, 61)!;
    const { rows } = layOutSide(only([bad]), { columns: room.columns, rows: 61 });
    const painted = paintSide(rows, room, 61, defaultTuiTheme).join("");
    // Only colours and columns.
    expect(painted.replace(/\u001B\[[\d;]*[mG]/gu, "")).not.toMatch(/[\u001B\n\u202E\u276F]/u);
    expect(text(await shown(only([bad]), [221, 61]))).toContain("1 of 5 done");
  });

  it("a sign of two cells moves nothing: the state still ends at the edge", async () => {
    const [checkout, , , server] = madeUpJobs("two swarms").jobs;
    const wide = { ...checkout!, name: "\u6771\u4EAC \u5927\u962A" };
    const room = sideRoom(200, 50)!;
    const { rows } = layOutSide(only([wide, server!]), { columns: room.columns, rows: 50 });
    const terminal = new Terminal({ cols: 200, rows: 50, allowProposedApi: true });
    const painted = paintSide(rows, room, 50, defaultTuiTheme);
    await new Promise<void>((done) => terminal.write(painted.join("\r\n"), done));
    const cell = (x: number): string => terminal.buffer.active.getLine(4)!.getCell(x)!.getChars();
    expect([
      cell(room.from + 2),
      cell(room.from + room.columns - 3),
      cell(room.from + room.columns - 2),
    ]).toEqual(["\u6771", "e", " "]);
  });

  it("behind a sign whose width nobody knows every column is told", () => {
    const [checkout, , , server] = madeUpJobs("two swarms").jobs;
    const room = sideRoom(200, 50)!;
    const rowOf = (name: string): string =>
      paintSide(
        layOutSide(only([{ ...checkout!, name }, server!]), { columns: room.columns, rows: 50 })
          .rows,
        room,
        50,
        defaultTuiTheme,
      )[4]!;
    const columns = (row: string): readonly string[] => row.match(/\u001B\[\d+G/gu) ?? [];
    expect(columns(rowOf("checkout"))).toEqual(["\u001B[152G"]);
    expect(columns(rowOf("\u2764\uFE0F checkout")).length).toBeGreaterThanOrEqual(3);
  });

  it("without colours no surface is written, only words", () => {
    const room = sideRoom(200, 50)!;
    const { rows } = layOutSide(madeUpJobs("plan"), { columns: room.columns, rows: 50 });
    const painted = paintSide(rows, room, 50, plainTuiTheme);
    expect(painted.join("")).not.toMatch(/\u001B\[[34]8/u);
    expect(painted[0]).toBe("");
    expect(painted[1]).toContain("create the game");
  });
});

/** A swarm of which only the ones who work are told. */
function swarmOf(working: readonly string[], done = 0): JobsNow {
  const [, languages] = madeUpJobs("two swarms").jobs;
  const [sample] = languages!.agents();
  const agents = working.map(
    (name, at): TeamHelper => ({
      ...sample!,
      id: name,
      name,
      begunAt: at,
    }),
  );
  const { numbers } = languages!;
  return only([
    {
      ...languages!,
      numbers: {
        ...numbers,
        all: working.length + done,
        working: working.length,
        waiting: 0,
        done,
      },
      agents: () => [...agents].reverse(),
    },
  ]);
}

it("an agent keeps its row until it ends, and the one that comes takes the row that is free", () => {
  const size = { columns: 36, rows: 50 };
  const names = ({ rows }: SideLayout): readonly string[] =>
    rows.filter(({ does }) => does !== undefined).map(({ left }) => left[0]!.text);
  const first = layOutSide(swarmOf(["a", "b", "c", "d", "e", "f", "g", "h"], 4), size);
  expect(names(first)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
  const next = layOutSide(
    swarmOf(["a", "b", "d", "e", "f", "g", "h", "i"], 5),
    size,
    undefined,
    first.kept,
  );
  expect(names(next)).toEqual(["a", "b", "i", "d", "e", "f", "g", "h"]);
  const low = layOutSide(swarmOf(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"], 4), {
    columns: 36,
    rows: 14,
  });
  expect(names(low)).toEqual(["d", "e", "f", "g", "h", "i", "j"]);
});

describe("when it changes", () => {
  afterEach(() => vi.useRealTimers());
  const picture = Array.from({ length: 61 }, () => "chat").join("\n");
  const at = { columns: 221, theme: defaultTuiTheme, isRead: false };
  const [before, after] = [swarmOf(["one", "two"], 9), swarmOf(["one", "three"], 9)];

  function side() {
    vi.useFakeTimers();
    let current: SideNow | undefined = { jobs: before };
    const opened: unknown[] = [];
    const list = new RightSide(
      () => paints.push(list.paint(picture, at)),
      () => Date.now(),
    );
    const paints: string[] = [];
    list.take({ current: () => current, onOpen: (page) => opened.push(page) });
    const paint = (): string => list.paint(picture, at);
    paint();
    return { list, paints, opened, paint, set: (now: SideNow | undefined) => (current = now) };
  }

  it("what the rows below show stands here in the same picture, and no picture is asked for", () => {
    const { paint, set, paints } = side();
    set({ jobs: after });
    expect(paint()).toContain("three");
    set(undefined);
    expect(paint()).toBe(picture);
    vi.advanceTimersByTime(5_000);
    expect(paints).toEqual([]);
  });

  it("nothing changes while the wheel turns, also not who needs you", () => {
    const { list, paint, set, paints } = side();
    const [job] = after.jobs;
    vi.advanceTimersByTime(2_000);
    const stood = paint();
    list.wheelCame();
    set({ jobs: only([{ ...job!, numbers: { ...job!.numbers, working: 1, needsYou: 1 } }]) });
    for (let turn = 0; turn < 20; turn += 1) {
      list.wheelCame();
      vi.advanceTimersByTime(16);
      expect(paint()).toBe(stood);
    }
    vi.advanceTimersByTime(133);
    expect(paints).toHaveLength(0);
    vi.advanceTimersByTime(2);
    expect(paints).toHaveLength(1);
    expect(paints[0]).toContain("three");
  });

  it("a job that stands on top in the rows below stands on top here, too", () => {
    const { paint, set } = side();
    const jobs = madeUpJobs("two swarms");
    const words = (): string => stripVTControlCharacters(paint());
    set({ jobs });
    expect(words()).toMatch(/checkout[^]*languages[^]*release check/u);
    set({ jobs, onTop: [jobs.jobs[2]!.id] });
    expect(words()).toMatch(/release check[^]*checkout[^]*languages/u);
  });

  it("a screen that is read aloud has no list beside the chat", () => {
    const { list } = side();
    expect(list.paint(picture, { ...at, isRead: true })).toBe(picture);
  });

  it("a page as wide as the window keeps its words", () => {
    const { list, paint } = side();
    expect(paint()).toContain("languages");
    const wide = picture.replace("chat", "w".repeat(200));
    expect(list.paint(wide, at)).toBe(wide);
    // Blanks and a band of one colour are no words.
    expect(
      list.paint(picture.replace("chat", `\u001B[44m${" ".repeat(221)}\u001B[0m`), at),
    ).toContain("languages");
  });

  it("a click opens what stood there when the button went down, and nothing while Omega asks", () => {
    const { list, opened, paint, set } = side();
    const event = (kind: MouseButtonEvent["kind"], row: number, col = 190): MouseButtonEvent => ({
      kind,
      row,
      col,
      button: "left",
    });
    const [page] = before.jobs.map(({ open }) => open);
    const click = (row: number, mayOpen = true, col = 190): readonly boolean[] => [
      list.mouse(event("press", row, col), mayOpen),
      list.mouse(event("release", row, col), mayOpen),
    ];
    // The name of the swarm (row 2), one of its agents (row 5), an empty row (row 1), and what lies below the list.
    expect([click(2), click(5), click(1), click(40)].flat()).toEqual(Array(8).fill(true));
    expect(opened).toEqual([page, { ...page, agent: "one" }]);
    expect(click(2, false)).toEqual([true, true]);
    expect(click(2, true, 100)).toEqual([false, false]);
    expect(opened).toHaveLength(2);
    // Let go elsewhere, also in the chat: nobody meant it, and it is no mark either.
    expect([
      list.mouse(event("press", 5), true),
      list.mouse(event("drag", 9, 90), true),
      list.mouse(event("release", 9, 90), true),
    ]).toEqual([true, true, true]);
    expect(opened).toHaveLength(2);
    set(undefined);
    paint();
    expect(click(5)).toEqual([false, false]);
  });
});

it("a thousand agents are laid out and painted in a few milliseconds", () => {
  const jobs = swarmOf(
    Array.from({ length: 32 }, (_, at) => `agent ${at}`),
    968,
  );
  const room = sideRoom(221, 61)!;
  layOutSide(jobs, { columns: room.columns, rows: 61 });
  const from = performance.now();
  for (let turn = 0; turn < 20; turn += 1)
    paintSide(
      layOutSide(jobs, { columns: room.columns, rows: 61 }).rows,
      room,
      61,
      defaultTuiTheme,
    );
  expect((performance.now() - from) / 20).toBeLessThan(20);
});

describe("world-class live right side", () => {
  it("shows human names, elapsed time, tokens, thinking, and failed reason below failed agent", async () => {
    const [checkout] = madeUpJobs("two swarms").jobs;
    const [sample] = checkout!.agents();
    const { end: _end, endedAt: _endedAt, ...running } = sample!;
    const now = 2_000_000;
    const helpers: TeamHelper[] = [
      {
        ...running,
        id: "h1",
        name: "physics.js",
        begunAt: now - 42_000,
        asks: { is: "sent", at: now - 15_000 },
        steps: running.steps.map((st) => ({ ...st, endedAt: now - 30_000 })),
        tokens: { input: 12_000, output: 2_000, cached: 0, unknown: 0, usd: 0.05 },
      },
      {
        ...sample!,
        id: "h2",
        name: "police.js",
        begunAt: now - 60_000,
        endedAt: now - 10_000,
        end: "failed",
        reason: "Too much for this model to read",
        tokens: { input: 18_000, output: 1_000, cached: 0, unknown: 0, usd: 0.07 },
      },
    ];
    const job: Job = {
      ...checkout!,
      name: "Make Neon District",
      about: "Make Neon District playable.",
      numbers: {
        all: 2,
        working: 1,
        waiting: 0,
        done: 0,
        failed: 1,
        stopped: 0,
        stopping: 0,
        needsYou: 0,
      },
      agents: () => [...helpers].reverse(),
    };
    const room = sideRoom(221, 61)!;
    const { rows } = layOutSide(
      only([job]),
      { columns: room.columns, rows: 61 },
      undefined,
      new Map(),
      now,
      {
        ...job.open,
        agent: "h1",
      },
    );
    const rendered = (await read(paintSide(rows, room, 61, defaultTuiTheme), 221))
      .map((line) => line.slice(room.from + 2).trimEnd())
      .join("\n");
    expect(rendered).toContain("Make Neon District playable");
    expect(rendered).toContain("Police");
    expect(rendered).toContain("Too much for this model to read");
    expect(rendered).toMatch(/❯ Physics +Thinking +42s · 14k/u);
  });

  it("repaints at 1 Hz via subscribe when SideNow.at advances", () => {
    const listeners = new Set<() => void>();
    const [checkout] = madeUpJobs("two swarms").jobs;
    let tick = 2_000_000;
    const repaints: number[] = [];
    const side = new RightSide(
      () => repaints.push(tick),
      () => tick,
    );
    side.take({
      current: () => ({ jobs: only([checkout!]), at: tick }),
      onOpen: () => {},
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });
    const picture = Array.from({ length: 61 }, () => "chat").join("\n");
    side.paint(picture, { columns: 221, theme: defaultTuiTheme, isRead: false });
    tick += 1_000;
    for (const fn of listeners) fn();
    expect(repaints).toEqual([2_001_000]);
    side.stop();
    expect(listeners.size).toBe(0);
  });
});

describe("right-side agent row alignment and metadata polish", () => {
  it("keeps elapsed time on handedAt-only agents, never clips Wrote <file> to bare Wrote, and aligns activities", async () => {
    const [base] = madeUpJobs("two swarms").jobs;
    const now = 60_000;
    const mk = (id: string, name: string, extra: Record<string, unknown>) => ({
      id,
      name,
      task: name,
      handedAt: 15_000,
      heardAt: 55_000,
      steps: [],
      asking: new Map(),
      changed: new Set<string>(),
      teams: [],
      ...extra,
    });
    const agents = [
      mk("a1", "physics.js", {
        asks: { is: "sent", at: 20_000 },
        tokens: { input: 20_000, output: 7_000 },
      }),
      mk("a2", "Write the marketing home", {
        asks: { is: "sent", at: 20_000 },
        tokens: { input: 20_000, output: 7_000 },
      }),
      mk("a3", "collision.js", {
        end: "done",
        endedAt: 58_000,
        changed: new Set(["neon-district/collision.js"]),
        tokens: { input: 20_000, output: 6_000 },
      }),
      mk("a4", "police.js", {
        end: "failed",
        endedAt: 55_000,
        reason: "Too much for this model to read",
        tokens: { input: 8_000, output: 1_000 },
      }),
    ];
    const swarm: Job = {
      ...base!,
      name: "Make Neon District",
      about: "Make Neon District",
      numbers: {
        all: 4,
        working: 2,
        waiting: 0,
        done: 1,
        failed: 1,
        stopped: 0,
        stopping: 0,
        needsYou: 0,
      },
      agents: () => agents as never,
    };
    const room = sideRoom(221, 61)!;
    const { rows } = layOutSide(
      only([swarm]),
      { columns: room.columns, rows: 30 },
      undefined,
      new Map(),
      now,
    );
    const painted = paintSide(rows, room, 30, defaultTuiTheme);
    const rendered = text(await read(painted, 221));
    expect(rendered).toMatch(/1\/4 done · 1 failed +━+/u);
    expect(rendered).toMatch(/Physics +Thinking +45s · 27k/u);
    expect(rendered).toMatch(/Marketing +Thinking +45s · 27k/u);
    expect(rendered).toMatch(/Collision +collision\.js 43s 26k +done/u);
    expect(rendered).not.toContain("Wrote · 26k");
    expect(rendered).toMatch(/Police +40s · 9k +failed/u);
    // Razor-straight activity column alignment between short and long names:
    const lines = rendered.split("\n");
    const physLine = lines.find((l) => l.includes("Physics"))!;
    const mktLine = lines.find((l) => l.includes("Marketing"))!;
    expect(physLine.indexOf("Thinking")).toBe(mktLine.indexOf("Thinking"));
    // Monochrome fallback draws · for unfilled bar cells:
    const mono = text(await read(paintSide(rows, room, 30, plainTuiTheme), 221));
    expect(mono).toMatch(/1\/4 done · 1 failed +[━-]+·+/u);
  });

  it("never exceeds panelWidth at 221x61 after monochrome bar substitution even with wide ambiguous characters", async () => {
    const [base] = madeUpJobs("two swarms").jobs;
    const room = sideRoom(221, 61)!;
    expect(room.columns).toBe(48);
    countWideSigns({ isWide: () => true, isTold: false });
    try {
      for (const doneCount of [1, 2, 3]) {
        const swarm: Job = {
          ...base!,
          name: "Make Neon District",
          about: "Make Neon District",
          numbers: {
            all: 4,
            working: Math.max(0, 3 - doneCount),
            waiting: 0,
            done: doneCount,
            failed: 1,
            stopped: 0,
            stopping: 0,
            needsYou: 0,
          },
          agents: () => [],
        };
        const { rows } = layOutSide(
          only([swarm]),
          { columns: room.columns, rows: 30 },
          undefined,
          new Map(),
          60_000,
        );
        for (const theme of [plainTuiTheme, defaultTuiTheme]) {
          const painted = paintSide(rows, room, 30, theme);
          for (const row of painted) {
            expect(cellWidth(stripVTControlCharacters(row))).toBeLessThanOrEqual(room.columns);
          }
          const lines = await read(painted, 221);
          for (const line of lines) {
            expect(line.trimEnd().length).toBeLessThanOrEqual(room.from + room.columns);
          }
        }
      }
      // Even an explicitly over-wide barRest row containing 2-cell `·` clamps strictly within 48 cells.
      const forcedWide = paintSide(
        [
          {
            left: [{ text: "2/4 done · 1 failed", look: "soft" }],
            right: [
              { text: "---------", look: "barDone" },
              { text: "·········", look: "barRest" },
            ],
          },
        ],
        room,
        1,
        plainTuiTheme,
      );
      expect(cellWidth(stripVTControlCharacters(forcedWide[0]!))).toBeLessThanOrEqual(room.columns);
    } finally {
      countWideSigns(undefined);
    }
  });

  it("preserves distinct original names in right-side agent rows when shortened names collide", async () => {
    const [base] = madeUpJobs("two swarms").jobs;
    const [sample] = [...base!.agents()];
    const { end: _e, endedAt: _ea, queued: _q, ...running } = sample!;
    const agents = [
      { ...running, id: "h1", name: "Write tests", task: "Write tests" },
      { ...running, id: "h2", name: "Build tests", task: "Build tests" },
      { ...running, id: "h3", name: "Write physics", task: "Write physics" },
    ];
    const swarm: Job = {
      ...base!,
      name: "Verify release",
      about: "Verify release",
      numbers: {
        all: 3,
        working: 3,
        waiting: 0,
        done: 0,
        failed: 0,
        stopped: 0,
        stopping: 0,
        needsYou: 0,
      },
      agents: () => [...agents].reverse(),
    };
    const out = text(await shown(only([swarm]), [221, 61]));
    expect(out).toContain("Write tests");
    expect(out).toContain("Build tests");
    expect(out).toContain("Physics");
  });

  it("does not collide cached paints when pageKey delimiters or onTop elements differ", async () => {
    const [base] = madeUpJobs("two swarms").jobs;
    const [sample] = [...base!.agents()];
    const { end: _e, endedAt: _ea, queued: _q, ...running } = sample!;
    const jobA: Job = {
      ...base!,
      id: "a,b",
      name: "Alpha",
      open: { board: 1, group: "a:b" },
      agents: () => [{ ...running, id: "", name: "Physics", task: "Physics" }],
    };
    const jobB: Job = {
      ...base!,
      id: "a",
      name: "Beta",
      open: { board: 1, group: "a" },
      agents: () => [{ ...running, id: "b", name: "Lights", task: "Lights" }],
    };
    const jobs = only([jobA, jobB]);
    const picture = Array.from({ length: 40 }, () => "chat").join("\n");
    const at = { columns: 221, theme: defaultTuiTheme, isRead: false };
    let current: SideNow = {
      jobs,
      onTop: ["a,b"],
      marked: { board: 1, group: "a:b", agent: "" },
    };
    const side = new RightSide(
      () => {},
      () => 1_000_000,
    );
    side.take({ current: () => current, onOpen: () => {} });

    const first = side.paint(picture, at);
    // Delimiter collision case 1: `{ board: 1, group: "a:b", agent: "" }` vs `{ board: 1, group: "a", agent: "b" }`
    current = {
      jobs,
      onTop: ["a,b"],
      marked: { board: 1, group: "a", agent: "b" },
    };
    const second = side.paint(picture, at);
    expect(second).not.toBe(first);

    // Delimiter collision case 2: `agent: ""` vs `agent: undefined`
    current = {
      jobs,
      onTop: ["a,b"],
      marked: { board: 1, group: "a:b" },
    };
    const third = side.paint(picture, at);
    expect(third).not.toBe(first);

    // Delimiter collision case 3: `onTop: ["a,b"]` vs `onTop: ["a", "b"]`
    const fourthBefore = side.paint(picture, at);
    current = {
      jobs,
      onTop: ["a", "b"],
      marked: { board: 1, group: "a:b" },
    };
    const fourthAfter = side.paint(picture, at);
    const plainBefore = (await read(fourthBefore.split("\n"), 221)).join("\n");
    const plainAfter = (await read(fourthAfter.split("\n"), 221)).join("\n");
    expect(plainBefore.indexOf("Alpha")).toBeLessThan(plainBefore.indexOf("Beta"));
    expect(plainAfter.indexOf("Beta")).toBeLessThan(plainAfter.indexOf("Alpha"));
  });
});

describe("T3-Code recursive Agent -> Sub-agent -> Sub-sub-agent tree & docked Message Board", () => {
  function buildThreeLevelSwarm(base = 1_735_600_000_000) {
    const boards = new TeamBoards(() => ({ text: "Ship v1.18 release", at: base }));
    boards.messageBegan();
    let seq = 0;
    const emit = (
      nodeId: string,
      kind: string,
      metadata: Record<string, unknown>,
      offsetMs = 0,
    ) => {
      seq += 1;
      boards.event({
        protocol: "omega-society-tree-event/v0",
        runId: "v118",
        nodeId,
        sequence: seq,
        timestamp: new Date(base + offsetMs + seq * 10).toISOString(),
        kind,
        metadata,
      } as Parameters<TeamBoards["event"]>[0]);
    };

    emit("root", "agent.society.expanded", { goal: "Ship v1.18 release" }, 0);
    emit(
      "root",
      "agent.task.delegated",
      {
        memberId: "coordinator",
        subtaskId: "s-coord",
        role: "coordinator",
        objective: "Coordinate 3 parallel lanes",
        model: "anthropic/claude-opus-4-6",
        effort: "high",
        depth: 0,
      },
      1_000,
    );
    emit(
      "root",
      "agent.task.delegated",
      {
        memberId: "backend",
        subtaskId: "s-backend",
        parentId: "coordinator",
        role: "implementer",
        objective: "Wire auth API endpoints",
        model: "claude-sonnet-4-6",
        effort: "medium",
        depth: 1,
      },
      2_000,
    );
    emit(
      "root",
      "agent.task.delegated",
      {
        memberId: "jwt-fix",
        subtaskId: "s-jwt",
        parentId: "backend",
        role: "worker",
        objective: "Fix refresh token TTL drift",
        model: "claude-haiku-4-5",
        effort: "low",
        depth: 2,
      },
      3_000,
    );
    emit(
      "root",
      "agent.task.completed",
      { memberId: "jwt-fix", subtaskId: "s-jwt", ok: true, summary: "Fixed token TTL; 18/18 pass" },
      41_000,
    );
    emit(
      "root",
      "agent.task.delegated",
      {
        memberId: "db-mig",
        subtaskId: "s-db",
        parentId: "backend",
        role: "worker",
        objective: "Run drizzle index migration",
        model: "claude-sonnet-4-6",
        effort: "medium",
        depth: 2,
      },
      4_000,
    );
    emit(
      "root",
      "agent.task.progress",
      { memberId: "db-mig", subtaskId: "s-db", text: "Applying migration 042" },
      25_000,
    );
    emit(
      "root",
      "agent.task.delegated",
      {
        memberId: "frontend",
        subtaskId: "s-fe",
        parentId: "coordinator",
        role: "implementer",
        objective: "Polish sidebar tree UX",
        model: "claude-sonnet-4-6",
        effort: "medium",
        depth: 1,
      },
      5_000,
    );
    emit(
      "root",
      "agent.task.delegated",
      {
        memberId: "theme-pass",
        subtaskId: "s-theme",
        parentId: "frontend",
        role: "worker",
        objective: "Check dark and light contrast",
        model: "claude-haiku-4-5",
        effort: "low",
        depth: 2,
      },
      6_000,
    );
    emit(
      "root",
      "agent.task.delegated",
      {
        memberId: "ci-check",
        subtaskId: "s-ci",
        parentId: "coordinator",
        role: "verifier",
        objective: "Verify bundle cap and tests",
        model: "claude-opus-4-6",
        effort: "high",
        depth: 1,
      },
      7_000,
    );
    emit(
      "root",
      "agent.task.completed",
      {
        memberId: "ci-check",
        subtaskId: "s-ci",
        ok: false,
        summary: "executor-error:bundle exceeded 14.60 MB",
      },
      29_000,
    );

    const board = boards.running!;
    board.onMessage({
      from: "jwt-fix",
      to: "backend",
      text: "[done] Token TTL fixed and 18/18 auth tests pass across all token lifetimes",
      at: base + 42_000,
    });
    board.onMessage({
      from: "db-mig",
      to: "all",
      kind: "finding",
      text: "Migration 042 adds composite index on session_id and expires_at for sub-2ms lookups",
      at: base + 55_000,
    });
    board.onMessage({
      from: "ci-check",
      to: "coordinator",
      text: "[stall] Bundle size hit 14.62 MB due to eager import; awaiting lazy load fix before green light",
      at: base + 68_000,
    });

    const now = base + 120_000;
    return { boards, board, jobs: jobsNow(boards, [], now), now };
  }

  it("formats model · effort pills cleanly in normal and compact modes", () => {
    expect(formatModelEffortPill("anthropic/claude-opus-4-6", "high")).toBe("opus-4.6 · high");
    expect(formatModelEffortPill("claude-sonnet-4-6", "medium", true)).toBe("sonnet·med");
    expect(formatModelEffortPill("claude-haiku-4-5-20251001", "low")).toBe("haiku-4.5 · low");
    expect(formatModelEffortPill("openai/gpt-5.4", "xhigh")).toBe("gpt-5.4 · xhigh");
    expect(formatModelEffortPill(undefined, "high")).toBe("high");
    expect(formatModelEffortPill("gpt-5.4", undefined)).toBe("gpt-5.4");
    expect(formatModelEffortPill(undefined, undefined)).toBeUndefined();
  });

  it("builds 3-level nested dropdown tree with chevrons, descendant counts, model·effort pills, and docked Message Board", () => {
    const { jobs, now } = buildThreeLevelSwarm();
    const job = jobs.jobs[0]!;
    const roots = buildSideTree(job);
    expect(roots).toHaveLength(1);
    const coord = roots[0]!;
    expect(coord.name).toBe("coordinator");
    expect(coord.descendantCount).toBe(6);
    expect(coord.urgentDescendant).toBe("failed");
    expect(coord.model).toBe("anthropic/claude-opus-4-6");
    expect(coord.effort).toBe("high");

    const backend = coord.children.find((c) => c.name === "backend")!;
    expect(backend.depth).toBe(1);
    expect(backend.descendantCount).toBe(2);
    expect(backend.children.map((c) => c.name)).toEqual(["jwt-fix", "db-mig"]);
    expect(backend.children[0]!.depth).toBe(2);

    // Flatten expanded vs collapsed backend
    const expanded = flattenSideTree(roots);
    expect(expanded).toHaveLength(7);
    const collapsedBackend = flattenSideTree(roots, new Set([backend.key]));
    expect(collapsedBackend).toHaveLength(5);
    expect(collapsedBackend.find((r) => r.node.key === backend.key)?.isCollapsed).toBe(true);

    // Render full sidebar at 240x55 room (48 cols x 55 rows)
    const { rows } = layOutSide(
      jobs,
      { columns: 48, rows: 55 },
      undefined,
      new Map(),
      now,
      undefined,
      {
        collapsed: new Set([backend.key]),
      },
    );
    const renderedText = rows
      .map((r) =>
        [
          ...r.left.map((w) => w.text),
          r.does?.text ?? "",
          ...(r.right === undefined ? [] : "text" in r.right ? [r.right.text] : r.right.map((w) => w.text)),
        ].join(" "),
      )
      .join("\n");
    expect(renderedText).toContain("▾ ");
    expect(renderedText).toContain("▸ ");
    expect(renderedText).toContain("@coordinator");
    expect(renderedText).toContain("@backend");
    expect(renderedText).toContain("+2");
    expect(renderedText.split("Message Board")[0] ?? "").not.toContain("@jwt-fix");
    expect(renderedText).toContain("opus·high");
    expect(renderedText).toContain("Message Board · 3");
    expect(renderedText).toContain("[All]");
    expect(renderedText).toContain("[done]");
    expect(renderedText).toContain("[finding]");
    expect(renderedText).toContain("[stall]");
  });

  it("supports interactive click toggle, Tab focus switch, agent board filter, post expand, and scroll pin on RightSide", () => {
    const { jobs, now } = buildThreeLevelSwarm();
    const opened: unknown[] = [];
    let repaints = 0;
    const side = new RightSide(() => {
      repaints += 1;
    });
    side.take({
      current: () => ({ jobs, at: now }),
      onOpen: (page) => opened.push(page),
    });

    const blankPicture = Array.from({ length: 55 }, () => "").join("\n");
    const room = sideRoom(240, 55)!;
    const painted1 = side.paint(blankPicture, {
      columns: 240,
      theme: defaultTuiTheme,
      isRead: false,
    });
    expect(painted1).toContain("@coordinator");
    expect(painted1).toContain("@jwt-fix");
    expect(painted1).toContain("Message Board · 3");

    // Keyboard: Space collapses coordinator (first selected node) -> hides all 6 descendants behind +6!
    expect(side.handleKey({ ch: " " })).toBe(true);
    expect(repaints).toBeGreaterThan(0);
    const paintedCollapsed = side.paint(blankPicture, {
      columns: 240,
      theme: defaultTuiTheme,
      isRead: false,
    });
    expect(paintedCollapsed).toContain("▸ ");
    expect(paintedCollapsed).toContain("+6");
    const treeSectionCollapsed = paintedCollapsed.split("Message Board")[0] ?? "";
    expect(treeSectionCollapsed).not.toContain("@jwt-fix");

    // Right arrow expands coordinator back
    expect(side.handleKey({ rightArrow: true })).toBe(true);
    // Down arrow moves to @backend, f toggles [@backend] board filter!
    expect(side.handleKey({ downArrow: true })).toBe(true);
    expect(side.handleKey({ ch: "f" })).toBe(true);
    expect(side.interactiveState().filterBySelected).toBe(true);
    const paintedFiltered = side.paint(blankPicture, {
      columns: 240,
      theme: defaultTuiTheme,
      isRead: false,
    });
    expect(paintedFiltered).toContain("[@backend]");
    // Only jwt-fix->backend and db-mig->all (both inside backend subtree!) match -> 2 messages (ci-check excluded!)
    expect(paintedFiltered).toContain("Message Board · 2");

    // Tab moves focus to Message Board, Up scrolls and unpins auto-follow, End re-pins
    expect(side.handleKey({ tab: true })).toBe(true);
    expect(side.interactiveState().focus).toBe("board");
    expect(side.handleKey({ upArrow: true })).toBe(true);
    expect(side.interactiveState().boardAutoFollow).toBe(false);
    expect(side.handleKey({ return: true })).toBe(true);
    expect(side.interactiveState().expandedPosts.size).toBe(1);
    expect(side.handleKey({ end: true })).toBe(true);
    expect(side.interactiveState().boardAutoFollow).toBe(true);
    expect(room.columns).toBe(48);
  });

  it("bounds Message Board memory strictly to 200 entries with monotonic sequence numbers", () => {
    const ring = new SwarmBoardRingBuffer(SWARM_BOARD_RING_CAPACITY);
    for (let i = 1; i <= 500; i += 1) {
      ring.push({
        at: 1_000 + i,
        kind: i % 3 === 0 ? "finding" : "handoff",
        from: `worker-${(i % 5) + 1}`,
        to: "board",
        content: i % 5 === 0 ? `[done] finished task ${i}` : `update #${i}`,
      });
    }
    expect(ring.size).toBe(200);
    expect(ring.totalSeen).toBe(500);
    expect(ring.droppedCount).toBe(300);
    expect(ring.entries()[0]!.no).toBe(301);
    expect(ring.entries().at(-1)!.no).toBe(500);
    expect(ring.entries().at(-1)!.tag).toBe("done");

    const { board, jobs } = buildThreeLevelSwarm();
    for (let i = 1; i <= 260; i += 1) {
      board.onMessage({ from: "db-mig", to: "board", text: `checkpoint ${i}`, at: 2_000_000 + i });
    }
    expect(board.boardFeed.length).toBeLessThanOrEqual(200);
    const collected = collectSideBoardMessages(jobs.jobs);
    expect(collected.length).toBe(200);
    expect(collected.at(-1)!.no).toBeGreaterThan(260);
  });

  it("moves terminal top-level subtrees into collapsible Previous agents · N in RightSide and toggles open/closed via Space/click", () => {
    const base = 1_735_600_000_000;
    const { boards, board, now } = buildThreeLevelSwarm(base);
    let seq = 50;
    const emit = (kind: string, metadata: Record<string, unknown>, offsetMs: number) => {
      seq += 1;
      boards.event({
        protocol: "omega-society-tree-event/v0",
        runId: "v118",
        nodeId: "root",
        sequence: seq,
        timestamp: new Date(base + offsetMs).toISOString(),
        kind,
        metadata,
      } as Parameters<TeamBoards["event"]>[0]);
    };
    emit(
      "agent.task.delegated",
      {
        memberId: "old-audit",
        subtaskId: "s-old",
        objective: "Audit old routes",
        model: "claude-haiku-4-5",
        effort: "low",
      },
      8_000,
    );
    emit(
      "agent.task.completed",
      { memberId: "old-audit", subtaskId: "s-old", ok: true, summary: "All routes clean" },
      35_000,
    );
    emit(
      "agent.task.delegated",
      {
        memberId: "smoke-run",
        subtaskId: "s-smoke",
        objective: "Run smoke suite",
        model: "claude-opus-4-6",
        effort: "high",
      },
      9_000,
    );
    emit(
      "agent.task.completed",
      {
        memberId: "smoke-run",
        subtaskId: "s-smoke",
        ok: false,
        summary: "executor-error:smoke failed",
      },
      60_000,
    );
    board.onMessage({
      from: "smoke-run",
      to: "coordinator",
      text: "[error] Smoke suite exited 1",
      at: base + 61_000,
    });

    const jobs = jobsNow(boards, [], now);
    const roots = buildSideTree(jobs.jobs[0]!);
    const part = partitionSideTreeRoots(roots);
    expect(part.active.map((r) => r.name)).toEqual(["coordinator"]);
    expect(part.previous.map((r) => r.name)).toEqual(["smoke-run", "old-audit"]);
    expect(part.previousFailedCount).toBe(1);

    const side = new RightSide(() => {});
    side.take({ current: () => ({ jobs, at: now }), onOpen: () => {} });
    const blank = Array.from({ length: 55 }, () => "").join("\n");

    const paintedCollapsed = side.paint(blank, {
      columns: 240,
      theme: defaultTuiTheme,
      isRead: false,
    });
    const treeCollapsed = paintedCollapsed.split("Message Board")[0] ?? "";
    expect(treeCollapsed).toContain("▸ ");
    expect(treeCollapsed).toContain("Previous agents · 2");
    expect(treeCollapsed).toContain("1 failed");
    expect(treeCollapsed).not.toContain("@old-audit");
    expect(side.interactiveState().previousExpanded).toBe(false);

    // Toggle Previous agents open via toggleNode / Space
    side.toggleNode(SIDE_PREVIOUS_AGENTS_KEY);
    expect(side.interactiveState().previousExpanded).toBe(true);
    const paintedExpanded = side.paint(blank, {
      columns: 240,
      theme: defaultTuiTheme,
      isRead: false,
    });
    const treeExpanded = paintedExpanded.split("Message Board")[0] ?? "";
    expect(treeExpanded).toContain("▾ ");
    expect(treeExpanded).toContain("Previous agents · 2");
    expect(treeExpanded).toContain("@smoke-run");
    expect(treeExpanded).toContain("@old-audit");
    expect(treeExpanded.indexOf("@smoke-run")).toBeLessThan(treeExpanded.indexOf("@old-audit"));
  });
});
