/**
 * How much of the window is the chat's own words: the rows of one whole turn, of the first lines and of the bottom, and the columns from edge to
 * edge, in the two windows that most people have. A row more here is a row less of every answer.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const savedColour = vi.hoisted(() => {
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});

import { Box } from "ink";
import type { ReactElement } from "react";
import { cellWidth } from "../cell-width.js";
import { bottomRowCount, NOTHING_RUNS, type RunningNow } from "./bottom-rows.js";
import { ActivityLane } from "./components/ActivityLane.js";
import { Branding } from "./components/Branding.js";
import { MessageLine } from "./components/MessageLine.js";
import { StatusBar } from "./components/StatusBar.js";
import { forgetLook, lookIn, MODES, painted } from "./components/surface/screen.test-helper.js";
import { insideMargins, surfaceWidth } from "./page.js";
import type { TuiTheme } from "./theme.js";
import type { TuiMessage, TuiStatus } from "./types.js";

afterAll(() => {
  if (savedColour === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedColour;
});

let theme: TuiTheme;
beforeEach(() => {
  theme = lookIn("dark");
});
afterEach(forgetLook);

const SIZES = [
  [80, 24],
  [120, 36],
] as const;

const ANSWER = [
  "The loop comes from two cookies with the same name.",
  "",
  "## What happens",
  "",
  "1. The sign-in handler writes the cookie.",
  "2. The refresh handler writes it again.",
  "",
  "```ts src/login.ts",
  "export const name = 1;",
  "export const more = 2;",
  "```",
  "",
  "Run the tests to check it.",
].join("\n");
const TURN: readonly TuiMessage[] = [
  { id: "u1", role: "user", text: "why does the login loop?" },
  { id: "a1", role: "assistant", text: ANSWER },
  { id: "run-closed-1", role: "system", text: "✓ Read 3 files in 9s" },
];

const rowsOf = (node: ReactElement, columns: number): readonly string[] =>
  painted(node, columns)
    .split("\n")
    .map((row) => row.replace(/\u001b\[[\d;:]*m/gu, "").trimEnd());

const turn = (columns: number, rows: number): ReactElement => (
  <Box flexDirection="column">
    {TURN.map((message, at) => (
      <MessageLine
        key={message.id}
        theme={theme}
        message={message}
        columns={columns}
        fullscreen
        isLow={rows < 30}
        beginsOmega={at === 1}
        underAnswer={at === 2}
      />
    ))}
  </Box>
);

const status = (more: Partial<TuiStatus> = {}): TuiStatus => ({
  model: "claude-opus-5-6",
  mode: "default",
  sandbox: true,
  turn: 1,
  inputTokens: 1,
  outputTokens: 1,
  costUsd: 0,
  costPriced: true,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
  workspacePath: "/work/shop",
  branch: "main",
  effort: "high",
  effortLevels: ["low", "high"],
  contextUsed: 20_000,
  contextMax: 200_000,
  usedUsd: 0.44,
  ...more,
});
const SWARM: RunningNow = {
  ...NOTHING_RUNS,
  helpers: 4,
  sum: {
    kinds: "1 swarm",
    forms: ["1 swarm, 4 agents working", "4 working"],
    agents: "4 agents working",
  },
};

describe.each(SIZES)("a window of %i x %i", (columns, rows) => {
  it("shows a whole turn in as many rows as it has lines, with one empty row between its blocks", () => {
    const seen = rowsOf(turn(columns, rows), columns).map((row) => row.trim());
    expect(seen).toEqual([
      "",
      "❯ why does the login loop?",
      "",
      "✦ The loop comes from two cookies with the same name.",
      "",
      "What happens",
      "1. The sign-in handler writes the cookie.",
      "2. The refresh handler writes it again.",
      "",
      expect.stringMatching(/^▄+$/u),
      expect.stringMatching(/^▕ {2}src\/login\.ts · TypeScript$/u),
      "▕  export const name = 1;",
      "▕  export const more = 2;",
      expect.stringMatching(/^▀+$/u),
      "",
      "Run the tests to check it.",
      "Read 3 files in 9s",
    ]);
  });

  it("gives at least nine columns of ten to the page, and never two empty rows after each other", () => {
    expect(surfaceWidth(columns) / columns).toBeGreaterThanOrEqual(0.9);
    const long = { id: "a2", role: "assistant", text: "word ".repeat(200).trim() } as const;
    const wide = rowsOf(
      <MessageLine theme={theme} message={long} columns={columns} fullscreen />,
      columns,
    );
    const widest = Math.max(...wide.map((row) => cellWidth(row.trim())));
    expect(widest).toBeGreaterThan(insideMargins(columns) - "word ".length);
    expect(rowsOf(turn(columns, rows), columns).join("\n")).not.toMatch(/\n *\n *\n/u);
  });

  it("opens with the Omega star beside the start details, also after an update", () => {
    const rendered = rowsOf(
      <Branding
        theme={theme}
        cwd="/work/shop"
        branch="main"
        model="Opus 5.6"
        safety="Omega asks before it changes files."
        news={["A swarm has one row for each agent", "Another line", "A third one"]}
        picture={{
          look: "drawing",
          phase: "printed",
          version: "1.16.0",
          rows,
        }}
        columns={columns}
      />,
      columns,
    );
    const joined = rendered.join("\n");
    expect(rendered.length).toBeLessThanOrEqual(rows);
    for (const row of rendered) expect(cellWidth(row)).toBeLessThanOrEqual(columns);
    expect(rendered.some((row) => /[⡀-⣿]/u.test(row))).toBe(true);
    expect(joined).toContain("Omega v1.16.0");
    expect(joined).toContain("Opus 5.6");
    expect(joined).toContain("A swarm has one row for each agent");
  });

  it("has one row at the bottom, and level, work, model and context stand in it", () => {
    for (const running of [NOTHING_RUNS, SWARM]) {
      const bottom = rowsOf(
        <StatusBar
          theme={theme}
          status={status()}
          columns={columns}
          rows={rows}
          running={running}
          more
        />,
        columns,
      );
      expect(bottom).toHaveLength(1);
      expect(bottom[0]).toContain("asks first");
      expect(bottom[0]).toContain("Opus 5.6");
      expect(bottom[0]).toMatch(/90% (?:of context )?left/u);
      if (running === SWARM) expect(bottom[0]).toContain("1 swarm, 4 agents working");
      expect(cellWidth(bottom[0]!)).toBeLessThanOrEqual(columns);
    }
  });

  it("gives each running step one row, however long what it says is", () => {
    const tools = [1, 2, 3].map((at) => ({
      id: `t${at}`,
      name: "terminal_exec",
      state: at === 1 ? ("ok" as const) : ("running" as const),
      detail: `npm run a-very-long-name-of-a-script ${"--with-an-option ".repeat(20)}`,
      ...(at === 1 ? { elapsedMs: 1200 } : {}),
    }));
    const lane = rowsOf(
      <ActivityLane theme={theme} tools={tools} columns={insideMargins(columns)} still />,
      columns,
    );
    expect(lane).toHaveLength(tools.length);
    expect(lane[1]).toMatch(/\(0s\)$/u);
  });
});

describe("the row at the bottom", () => {
  it("lets go first what is said elsewhere too, and at 120 columns has all of it", () => {
    const row = (columns: number, more: object = {}): string =>
      rowsOf(
        <StatusBar theme={theme} status={status()} columns={columns} rows={30} more {...more} />,
        columns,
      )[0]!.trim();
    expect(row(120)).toMatch(
      /^asks first \(shift\+tab\) · shop · main {4,}Opus 5\.6 · high {2}90% left ━{9}─ {2}\$0\.44$/u,
    );
    // First goes how the level changes; the money, the model and how much context is left stay.
    expect(row(80)).toMatch(/^asks first · shop · main {4,}Opus 5\.6 · high {2}90% left ━{5}─ {2}\$0\.44$/u);
    expect(row(80, { running: SWARM })).toMatch(
      /^asks first · 1 swarm, 4 agents working {4,}Opus 5\.6.* {2}90% left.* {2}\$0\.44$/u,
    );
  });

  it("keeps its two ends apart at every width, also when there is no room for all of it", () => {
    for (let columns = 60; columns <= 160; columns += 1)
      for (const running of [NOTHING_RUNS, SWARM])
        expect(
          rowsOf(
            <StatusBar theme={theme} status={status()} columns={columns} rows={30} running={running} more />,
            columns,
          )[0],
          `${columns} columns`,
        ).toMatch(/\S {4,}Opus 5\.6/u);
  });

  it("says what has just happened before where the chat works", () => {
    const ended = { label: "npm run build", words: "ended after 12m", tone: "quiet" } as const;
    const row = rowsOf(
      <StatusBar
        theme={theme}
        status={status()}
        columns={80}
        rows={30}
        running={{ ...NOTHING_RUNS, ended }}
        more
      />,
      80,
    )[0]!;
    expect(row).toContain("npm run build ended after 12m");
    expect(row).toMatch(/Opus 5\.6.* {2}90% left.* {2}\$0\.44$/u);
  });

  it("keeps the model, also one with a long name, from 60 columns on", () => {
    for (const model of ["claude-opus-5-6", "a-very-long-name-of-a-model-from-somewhere"])
      for (const columns of [60, 70, 80, 120]) {
        const row = rowsOf(
          <StatusBar
            theme={theme}
            status={status({ model })}
            columns={columns}
            rows={30}
            running={SWARM}
          />,
          columns,
        );
        expect(row, row[0]).toHaveLength(1);
        // A long name gets shorter before the count of the agents does.
        expect(row[0]).toMatch(
          columns < 80
            ? /asks first · .*4 (?:agents )?working .*(?:Opus 5\.6|a-very-long-na).*90% (?:of context )?left/u
            : /asks first · 1 swarm, 4 agents working .*(?:Opus 5\.6|a-very-long-na).*90% left/u,
        );
      }
    expect(
      rowsOf(
        <StatusBar theme={theme} status={status()} columns={40} rows={30} running={SWARM} />,
        40,
      )[1],
    ).toContain("Opus 5.6");
  });

  it("names the branch alone when the folder has no room, and never behind what runs", () => {
    const seen = new Set<string>();
    for (let columns = 60; columns <= 130; columns += 1) {
      const row = rowsOf(
        <StatusBar theme={theme} status={status()} columns={columns} rows={30} running={SWARM} />,
        columns,
      )[0]!;
      expect(row).not.toMatch(/working, /u);
      seen.add(/ · shop · main {2,}/u.test(row) ? "both" : / · main {2,}/u.test(row) ? "branch" : "none");
    }
    expect(seen).toEqual(new Set(["both", "branch", "none"]));
  });

  it("is a second one only with /verbose, whose figures need it, and in a narrow window", () => {
    expect([
      bottomRowCount(24, 80),
      bottomRowCount(24, 80, true),
      bottomRowCount(20, 80, true),
      bottomRowCount(undefined, 80),
    ]).toEqual([1, 2, 1, 1]);
    expect([bottomRowCount(24, 59), bottomRowCount(24, 60), bottomRowCount(20, 40)]).toEqual([
      2, 1, 1,
    ]);
    expect(
      rowsOf(<StatusBar theme={theme} status={status()} columns={120} rows={36} details />, 120),
    ).toHaveLength(2);
  });

  it.each(MODES)("is one row in every way that terminals show colours: %s", (mode) => {
    theme = lookIn(mode);
    expect(
      rowsOf(<StatusBar theme={theme} status={status()} columns={80} rows={24} />, 80),
    ).toHaveLength(1);
  });
});
