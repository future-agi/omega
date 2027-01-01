/**
 * What the look of the chat stands for, whatever else changes: the star of Future AGI opens it in every ordinary window and moves, and no
 * name of a speaker stands anywhere. A sign says who speaks, in the row of the first words: `❯` the person, `✦` Omega.
 */
import { Box, Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insideMargins, marginOf, surfaceEdge, surfacePad, surfaceWidth } from "../page.js";
import { cardFitsBelow, rowsAboveStart, starSize } from "../start-picture.js";
import { createStar, STAR_CELLS, STAR_RESTS_AT, STAR_WAITS_AT } from "../start-star.js";
import { rolesOf } from "../theme.js";
import { Branding, serversAtStart, START_KEYS } from "./Branding.js";
import { forgetStar, starIsStill } from "./StartStar.js";
import { EMPTY_STAR, OMEGA_STAR, PERSON_MARK } from "./surface/marks.js";
import { OmegaPart, omegaRows } from "./surface/OmegaRow.js";
import { InWords } from "./surface/place.js";
import { forgetLook, lookIn, MODES, painted, screenOf } from "./surface/screen.test-helper.js";
import { WriteBox } from "./surface/WriteBox.js";
import { YouBlock, YouRow } from "./surface/YouBlock.js";

/** Colours are drawn here too: chalk asks for them once, when it is loaded. */
vi.hoisted(() => {
  process.env["FORCE_COLOR"] = "3";
});

const LOOK = { isLight: false, signs: "quarters", colours: "all", ground: [17, 18, 23] } as const;
const NAMES = /\b(?:You|Omega)\b|[◆◇]/u;
const FRAME = /[│┃┌┐└┘▄▀]/u;

const rowsOf = (frame: string | undefined): readonly string[] =>
  (frame ?? "")
    .replace(/\u001b\[[\d;]*m/gu, "")
    .split("\n")
    .map((row) => row.trimEnd());

beforeEach(forgetStar);
afterEach(() => {
  cleanup();
  forgetLook();
  forgetStar();
  vi.useRealTimers();
});

describe("the star of the start", () => {
  it.each([
    { columns: 140, rows: 42, size: "large" },
    { columns: 80, rows: 24, size: "small" },
  ] as const)(
    "stands whole in a window of $columns by $rows, with the words beside it",
    ({ columns, rows, size }) => {
      const theme = lookIn("dark");
      expect(starSize(columns, rows)).toBe(size);
      const frame = rowsOf(
        painted(
          <Branding
            theme={theme}
            cwd="/work/shop"
            branch="main"
            model="Opus 5.6"
            mcp="2 MCP servers connected"
            columns={columns}
            picture={{ look: LOOK, phase: "printed", version: "1.17.2", rows }}
          />,
          columns,
        ),
      );
      const star = rowsOf(
        createStar({ ...LOOK, size })
          .at(STAR_RESTS_AT)
          .join("\n"),
      );
      expect(frame).toHaveLength(STAR_CELLS[size].rows);
      // Every row of the star is there, in one straight column.
      const at = frame.reduce<number>(
        (left, row) => Math.min(left, /\S/u.test(row) ? row.search(/\S/u) : left),
        columns,
      );
      const drawn = star.reduce<number>(
        (left, row) => Math.min(left, /\S/u.test(row) ? row.search(/\S/u) : left),
        columns,
      );
      star.forEach((row, index) => expect(frame[index]!.slice(at - drawn)).toContain(row.trim()));
      // The words beside it, each once, from the same column on.
      const wordsAt = frame.find((row) => row.includes("Omega v1.17.2"))!.indexOf("Omega v1.17.2");
      for (const words of ["Omega v1.17.2", "Future AGI", "Opus 5.6", "shop (main)", START_KEYS])
        expect(
          frame.filter((row) => row.indexOf(words) === wordsAt),
          words,
        ).toHaveLength(1);
      for (const row of frame) expect(row.length).toBeLessThanOrEqual(columns);
    },
  );

  it.each(["large", "small"] as const)(
    "moves: the %s one is another picture at every moment until it rests",
    (size) => {
      const star = createStar({ ...LOOK, size });
      const pictures = [STAR_WAITS_AT, 0.4, 1, 1.6, 3, 4.5, STAR_RESTS_AT].map((seconds) =>
        star.at(seconds).join("\n"),
      );
      expect(new Set(pictures).size).toBe(pictures.length);
      expect(star.at(STAR_RESTS_AT + 60)).toEqual(star.at(STAR_RESTS_AT));
    },
  );

  it("never holds a key: the first one stops the motion, and the next start begins it anew", async () => {
    vi.useFakeTimers();
    const theme = lookIn("dark");
    const onRest = vi.fn();
    const app = render(
      <Branding
        theme={theme}
        cwd="/work/shop"
        columns={80}
        picture={{ look: LOOK, phase: "moves", version: "1", rows: 24, onRest }}
      />,
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(starIsStill()).toBe(false);
    app.stdin.write("a");
    await vi.advanceTimersByTimeAsync(50);
    expect(onRest).toHaveBeenCalledTimes(1);
    expect(starIsStill()).toBe(true);
    // As `/new` and `/clear` do.
    forgetStar();
    expect(starIsStill()).toBe(false);
  });

  it("stands in every ordinary window, and leaves room for the box and for a question where there is any", () => {
    for (let columns = 60; columns <= 240; columns += 20)
      for (let rows = 24; rows <= 80; rows += 1) {
        const size = starSize(columns, rows)!;
        expect(size, `${columns} by ${rows}`).toBeDefined();
        const ends = rowsAboveStart(size, columns, rows) + STAR_CELLS[size].rows;
        expect(rows - ends, `${columns} by ${rows}`).toBeGreaterThanOrEqual(6);
        if (rows >= STAR_CELLS[size].rows + 21)
          expect(cardFitsBelow(size, columns, rows)).toBe(true);
      }
  });

  it("says of the connected tools only what is so", () => {
    const servers = (...states: readonly ("works" | "connecting" | "broken" | "off")[]) =>
      serversAtStart(states.map((state) => ({ state })));
    expect(serversAtStart(undefined)).toBeUndefined();
    expect(servers("off")).toBeUndefined();
    expect(servers("works")).toBe("1 MCP server connected");
    expect(servers("works", "works", "off")).toBe("2 MCP servers connected");
    expect(servers("works", "connecting")).toBe("connecting 2 MCP servers");
    expect(servers("works", "broken")).toBe("1 of 2 MCP servers connected");
  });
});

describe("no name of a speaker", () => {
  const WIDTHS = [220, 140, 100, 80, 60, 45, 30];
  const everywhere = MODES.flatMap((mode) => WIDTHS.map((columns) => [mode, columns] as const));

  it.each(everywhere)("the person's message begins with ❯: %s, %i columns", (mode, columns) => {
    const theme = lookIn(mode);
    const text = "why is the checkout slow?";
    const signAt = surfaceEdge(columns) + Math.max(0, surfacePad(columns) - 2);
    for (const node of [
      <YouBlock key="block" theme={theme} columns={columns} text={`${text}\n${text}`} />,
      <YouRow key="row" theme={theme} columns={columns} words={text} />,
    ]) {
      const rows = rowsOf(painted(node, columns));
      expect(rows[0]).toBe(`${" ".repeat(signAt)}${PERSON_MARK} ${text}`);
      expect(rows.join("\n")).not.toMatch(NAMES);
      expect(rows.join("\n")).not.toMatch(FRAME);
      expect(rows.join("").split(PERSON_MARK)).toHaveLength(2);
      // What goes on stands under the first word, and no empty row belongs to the message.
      for (const row of rows.slice(1)) expect(row).toBe(`${" ".repeat(signAt + 2)}${text}`);
    }
  });

  it("the band of the message reaches from edge to edge of the page, and is one row high", async () => {
    const theme = lookIn("dark");
    const { youBand } = rolesOf(theme);
    expect(youBand).toBeDefined();
    const screen = await screenOf(<YouBlock theme={theme} columns={140} text="hello" />, 140);
    expect(screen).toHaveLength(1);
    const [from, to] = [surfaceEdge(140), surfaceEdge(140) + surfaceWidth(140)];
    screen[0]!.forEach(({ fill }, column) =>
      expect(fill, `column ${column}`).toBe(column >= from && column < to ? youBand : undefined),
    );
  });

  it("long pastes stay one quiet chip", () => {
    const pasted = Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n");
    const rows = rowsOf(
      painted(
        <YouBlock theme={lookIn("dark")} columns={140} text={`look at this\n\n${pasted}`} />,
        140,
      ),
    );
    expect(rows).toHaveLength(2);
    expect(rows[1]!.trim()).toBe("[Paste #1 · 40 lines]");
  });

  it.each(everywhere)(
    "Omega's words begin beside its star, in the same row: %s, %i columns",
    (mode, columns) => {
      const theme = lookIn(mode);
      const part = (hasStar: boolean): readonly string[] =>
        rowsOf(
          painted(
            <InWords columns={columns}>
              <OmegaPart theme={theme} hasStar={hasStar}>
                <Text>The first row</Text>
                <Text>and the second</Text>
              </OmegaPart>
            </InWords>,
            insideMargins(columns),
          ),
        );
      // Without a column before the words there is no star, and nothing moves for it.
      expect(part(false)).toEqual(["The first row", "and the second"]);
      expect(omegaRows(columns)).toBe(0);
      const rows = part(true);
      expect(rows).toHaveLength(2);
      expect(rows.join("\n")).not.toMatch(NAMES);
    },
  );

  it("the star stands two columns before the words, once", () => {
    const rows = rowsOf(
      painted(
        <OmegaPart theme={lookIn("dark")} columns={140}>
          <Box marginLeft={marginOf(140)} flexDirection="column">
            <Text>The first row</Text>
            <Text>and the second</Text>
          </Box>
        </OmegaPart>,
        140,
      ),
    );
    const before = " ".repeat(marginOf(140) - 2);
    expect(rows).toEqual([`${before}${OMEGA_STAR} The first row`, `${before}  and the second`]);
    expect(OMEGA_STAR).toBe("✦");
    expect(EMPTY_STAR).toBe("✧");
  });

  it.each(everywhere)(
    "the message box is ❯ between two hairlines, open at its sides: %s, %i columns",
    (mode, columns) => {
      const theme = lookIn(mode);
      for (const hasKeys of [true, false]) {
        const rows = rowsOf(
          painted(
            <WriteBox theme={theme} columns={columns} hasKeys={hasKeys}>
              <Text>hello</Text>
            </WriteBox>,
            columns,
          ),
        );
        const hairline = `${" ".repeat(surfaceEdge(columns))}${"─".repeat(surfaceWidth(columns))}`;
        const signAt = surfaceEdge(columns) + Math.max(0, surfacePad(columns) - 2);
        expect(rows).toEqual([hairline, `${" ".repeat(signAt)}${PERSON_MARK} hello`, hairline]);
        expect(rows.join("\n")).not.toMatch(NAMES);
        expect(rows.join("\n")).not.toMatch(FRAME);
      }
    },
  );
});
