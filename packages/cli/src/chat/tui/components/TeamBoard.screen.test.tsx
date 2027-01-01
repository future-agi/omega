/**
 * The team as it stands on a real terminal screen, read back cell by cell: one row that was laid out is one row of the screen, with and
 * without surfaces, so a click hits what one sees; the marked row can be told apart in every terminal; and all of it can be read.
 */
import { Terminal, type IBufferCell } from "@xterm/headless";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { contrastRatio, fixedColourHex } from "../readable-palette.js";
import { cleaned, recordedTeam } from "../team-recorded.test-helper.js";
import { TeamBoards } from "../team-boards.js";
import { drawTeam, FIRST_VIEW, teamBlock, type TeamScreen } from "../team-draw.js";
import { clickTeam, openedView, pressTeam } from "../team-keys.js";
import type { TeamBoardModel } from "../team-rows.js";
import type { Row } from "../team-cells.js";
import type { RowLook } from "../team-table.js";
import type { TuiTheme } from "../theme.js";

const savedForceColor = vi.hoisted(() => {
  // chalk looks once, when it is loaded, whether colours are wanted.
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});
const { Box, renderToString } = await import("ink");
const { LaidRows } = await import("./surface/LaidRows.js");
const theme = await import("../theme.js");

beforeAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});
afterEach(() => theme.setTuiColourDepth("truecolor"));
afterAll(() => vi.restoreAllMocks());

const hex = (value: number): string => `#${value.toString(16).padStart(6, "0")}`;
const colourOf = (cell: IBufferCell, which: "Fg" | "Bg"): string | undefined => {
  const value = cell[`get${which}Color`]();
  if (cell[`is${which}RGB`]()) return hex(value);
  return cell[`is${which}Palette`]() && value >= 16 ? fixedColourHex(value) : undefined;
};

async function onScreen(
  look: TuiTheme,
  columns: number,
  rows: readonly Row[],
  looks: readonly (RowLook | undefined)[],
) {
  const text = renderToString(
    <Box flexDirection="column" width={columns}>
      <LaidRows theme={look} columns={columns} rows={rows} looks={looks} hasKeys />
    </Box>,
    { columns },
  );
  const lines = text.split("\n");
  const terminal = new Terminal({
    cols: columns,
    rows: Math.max(2, lines.length),
    allowProposedApi: true,
    convertEol: true,
  });
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  const screen = lines.map((_, y) =>
    Array.from({ length: columns }, (_cell, x) => {
      const cell = terminal.buffer.active.getLine(y)!.getCell(x)!;
      return {
        sign: cell.getChars() || " ",
        colour: colourOf(cell, "Fg"),
        fill: colourOf(cell, "Bg"),
        reversed: cell.isInverse() !== 0,
      };
    }),
  );
  terminal.dispose();
  return screen;
}

/** The team half way: some are done, one has failed, two work. */
function halfWay(): { readonly board: TeamBoardModel; readonly now: number } {
  const { start, steps } = recordedTeam("team5");
  const boards = new TeamBoards(() => ({ text: "Look at the shop", at: start - 1_000 }));
  boards.messageBegan();
  const to = cleaned({
    onSocietyBoardEvent: (event) => boards.event(event),
    onTeamWatch: (event) => boards.watch(event),
  });
  for (const step of steps) if (step.ms <= 30_000) step.play(to);
  return { board: boards.running!, now: start + 30_000 };
}
const words = (row: Row): string =>
  row
    .map(({ text }) => text)
    .join("")
    .trimEnd();

const TERMINALS: readonly (readonly [string, () => TuiTheme])[] = [
  ["dark", () => theme.defaultTuiTheme],
  ["256 colours", () => (theme.setTuiColourDepth("ansi256"), theme.defaultTuiTheme)],
  ["16 colours", () => (theme.setTuiColourDepth("ansi16"), theme.defaultTuiTheme)],
  ["no colour", () => theme.plainTuiTheme],
];

describe.each(TERMINALS)("the team on a screen: %s", (_, lookOf) => {
  it.each([
    [200, 50],
    [100, 30],
    [80, 24],
    [60, 20],
    [40, 12],
  ])(
    "%i columns, %i rows: every row stands where it was laid out, and can be read",
    async (columns, rows) => {
      const { board, now } = halfWay();
      const screen: TeamScreen = {
        board,
        now,
        columns,
        rows,
        controls: true,
        others: 0,
        view: openedView(FIRST_VIEW, { board }),
      };
      const look = lookOf();
      const pages = [
        screen,
        { ...screen, view: pressTeam(screen, "", { return: true }).view },
        { ...screen, view: pressTeam(screen, "2", {}).view },
      ];
      for (const page of pages) {
        const frame = drawTeam(page);
        const seen = await onScreen(look, columns, frame.rows, frame.looks!);
        expect(seen).toHaveLength(rows - 1);
        seen.forEach((row, index) => {
          const kind = frame.looks![index]?.kind;
          const said = row.map(({ sign }) => sign).join("");
          expect(said.replace(/^[\s│]*[❯✦]/u, (sign) => " ".repeat(sign.length)).trim()).toContain(
            words(frame.rows[index]!).trim(),
          );
          if (kind === "marked") {
            expect(said).toMatch(/^[ │]*❯/u);
            // Told apart by a fill, or reversed where none can be drawn.
            const isFilled = row.some(({ fill }) => fill !== undefined);
            expect(isFilled || row.some(({ reversed }) => reversed)).toBe(true);
          } else if (kind !== "marked too")
            expect(row.some(({ reversed }) => reversed)).toBe(false);
          for (const { sign, colour, fill } of row)
            if (fill !== undefined && sign !== " " && sign !== "━")
              expect(
                contrastRatio(colour!, fill),
                `${sign} in ${said.trim()}`,
              ).toBeGreaterThanOrEqual(4.5);
        });
        expect(frame.looks!.filter((one) => one?.kind === "marked")).toHaveLength(1);
        // Where no surface can be drawn a thin frame stands round what has the keys, and costs no row.
        const isFramed = seen[0]!.some(({ sign }) => sign === "┌");
        expect(isFramed).toBe(rows >= 30 && !seen.flat().some(({ fill }) => fill !== undefined));
      }
    },
  );
});

describe("a window of 60 columns", () => {
  it("has the time of each one, and its name whole", async () => {
    const { board, now } = halfWay();
    const screen: TeamScreen = {
      board,
      now,
      columns: 60,
      rows: 20,
      controls: true,
      others: 0,
      view: openedView(FIRST_VIEW, { board }),
    };
    const text = drawTeam(screen).rows.map(words).join("\n");
    expect(text).toMatch(/^Who +State +What +Time$/mu);
    for (const { name } of board.current()) expect(text).toContain(`${name} `);
  });
});

describe("a click on the team", () => {
  it.each([
    [120, 40],
    [80, 24],
    [60, 20],
  ])(
    "%i columns, %i rows: chooses the one whose row it hits, and a second one opens it",
    async (columns, rows) => {
      const { board, now } = halfWay();
      const screen: TeamScreen = {
        board,
        now,
        columns,
        rows,
        controls: true,
        others: 0,
        view: openedView(FIRST_VIEW, { board }),
      };
      const { rows: laid, looks } = drawTeam(screen);
      const seen = await onScreen(theme.defaultTuiTheme, columns, laid, looks!);
      for (const { id, name } of board.current()) {
        const row =
          seen.findIndex((cells) =>
            cells
              .map(({ sign }) => sign)
              .join("")
              .replace("❯", " ")
              .trimStart()
              .startsWith(`${name} `),
          ) + 1;
        const chosen = clickTeam(
          { ...screen, view: { ...screen.view, chosen: "omega" } },
          { row, col: 8 },
        ).view;
        expect(chosen.chosen, name).toBe(id);
        expect(clickTeam({ ...screen, view: chosen }, { row, col: 8 }).view.reader).toMatchObject({
          kind: "helper",
          id,
        });
      }
    },
  );
});

describe("the team in the chat", () => {
  it.each([200, 100, 80, 60])(
    "%i columns: a table that can be read, as wide as everything else",
    async (columns) => {
      const { board, now } = halfWay();
      const block = teamBlock(board, now, { columns, rows: 40 }, "Ctrl+O");
      const seen = await onScreen(
        theme.defaultTuiTheme,
        columns,
        block.map(({ row }) => row),
        block.map(({ look }) => look),
      );
      expect(seen).toHaveLength(block.length);
      // The first and the last row may be drawn as half a row, with a sign in place of a fill.
      const isEdge = (row: (typeof seen)[number]): boolean =>
        row.some(({ sign }) => /[▄▀]/u.test(sign));
      const ends = new Set(
        seen
          .filter((row) => !isEdge(row))
          .map((row) => row.map(({ fill }) => fill !== undefined).lastIndexOf(true)),
      );
      expect(ends.size).toBe(1);
      for (const { sign, colour, fill } of seen.filter((row) => !isEdge(row)).flat())
        if (fill !== undefined && sign !== " ")
          expect(contrastRatio(colour!, fill)).toBeGreaterThanOrEqual(4.5);
    },
  );
});
