/** What an answer looks like in the cells of a terminal: every letter reads on what it stands on, and nothing loses its colour in the next row. */
import { Terminal, type IBufferCell } from "@xterm/headless";
import type { ReactElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { contrastRatio } from "../readable-palette.js";
import type { TuiTheme } from "../theme.js";

const saved = vi.hoisted(() => {
  // chalk and the theme look once, when they are loaded, whether colours are wanted and how many there are.
  const before = { FORCE_COLOR: process.env.FORCE_COLOR, COLORTERM: process.env.COLORTERM };
  Object.assign(process.env, { FORCE_COLOR: "3", COLORTERM: "truecolor" });
  return before;
});
const { Box, renderToString } = await import("ink");
const { MessageLine } = await import("./MessageLine.js");
const { defaultTuiTheme, lightTuiTheme, rolesOf } = await import("../theme.js");

beforeAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
afterEach(() => vi.restoreAllMocks());

interface Cell {
  readonly sign: string;
  readonly colour: string | undefined;
  readonly fill: string | undefined;
}
const hex = (cell: IBufferCell, side: "Fg" | "Bg"): string | undefined => {
  const isRgb = side === "Fg" ? cell.isFgRGB() : cell.isBgRGB();
  const value = side === "Fg" ? cell.getFgColor() : cell.getBgColor();
  return isRgb ? `#${value.toString(16).padStart(6, "0")}` : undefined;
};
async function screenOf(
  node: ReactElement,
  columns: number,
): Promise<readonly (readonly Cell[])[]> {
  const text = renderToString(
    <Box flexDirection="column" width={columns}>
      {node}
    </Box>,
    { columns },
  );
  const rows = text.split("\n").length;
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  return Array.from({ length: rows }, (_row, y) =>
    Array.from({ length: columns }, (_cell, x) => {
      const cell = terminal.buffer.active.getLine(y)!.getCell(x)!;
      return { sign: cell.getChars() || " ", colour: hex(cell, "Fg"), fill: hex(cell, "Bg") };
    }),
  );
}

const ANSWER = [
  "## What I found",
  "",
  "The cart calls `getPrice(item.id)` once **for `every` item**, see [the guide](https://example.com/guide/with/a/long/name/in/it) and more words behind it.",
  "",
  "| Where | Time |",
  "|---|---|",
  "| `cart.js` | 1,840 ms |",
  "",
  "> a quotation of more words than one row can take in a window of sixty columns",
  "",
  "```js src/cart.js",
  "// a remark",
  'export const total = async (items) => { return 0 + "text" + items.map((item) => item.price).reduce((sum, price) => sum + price, 0); };',
  "```",
  "",
  "```diff",
  "@@ -1,2 +1,2 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3; // the words of this line go on below it, for there are many more of them here",
  "```",
].join("\n");
const shown = (theme: TuiTheme, columns = 60): Promise<readonly (readonly Cell[])[]> =>
  screenOf(
    <MessageLine
      theme={theme}
      message={{ id: "a", role: "assistant", text: ANSWER }}
      columns={columns}
      fullscreen
    />,
    columns,
  );
const rowWith = (screen: readonly (readonly Cell[])[], words: string): readonly Cell[] => {
  const row = screen.find((cells) =>
    cells
      .map(({ sign }) => sign)
      .join("")
      .includes(words),
  );
  expect(row, words).toBeDefined();
  return row!;
};

describe("the marks of an answer", () => {
  it("bold and italic words are that in every row that they take, in a sentence and in a heading", () => {
    const strong = "many strong words that go on over the edge of a row and over the next one";
    for (const [text, code] of [
      [`**${strong}**`, "\x1b[1m"],
      [`*${strong}*`, "\x1b[3m"],
      [`# ${strong}`, "\x1b[1m"],
    ] as const) {
      const rows = renderToString(
        <MessageLine
          theme={defaultTuiTheme}
          message={{ id: "a", role: "assistant", text }}
          columns={36}
          fullscreen
        />,
        { columns: 36 },
      )
        .split("\n")
        .filter((row) => /strong|edge|next/u.test(row));
      expect(rows.length).toBeGreaterThan(1);
      expect(
        rows.filter((row) => !row.includes(code)),
        text,
      ).toEqual([]);
    }
  });
});

describe("the colours of an answer", () => {
  it.each([
    ["dark", defaultTuiTheme, "#1e1e1e"],
    ["light", lightTuiTheme, "#ffffff"],
  ] as const)("every letter has at least 4.5 to 1: %s", async (_name, theme, page) => {
    const screen = await shown(theme);
    // The three kinds of surface are really there.
    const { surface, added, removed } = rolesOf(theme);
    expect(
      [surface, added, removed].every((fill) => screen.flat().some((cell) => cell.fill === fill)),
    ).toBe(true);
    const faint = screen.flat().flatMap(({ sign, colour, fill }) => {
      if (/[▄▀▕▎\u2500-\u257f]/u.test(sign)) return []; // the edge or the rail of a surface, the lines of a table: no letters
      if (sign === " " || colour === undefined)
        return sign === " " || fill === undefined
          ? []
          : [`${sign} has the terminal's own colour on ${fill}`];
      const reached = contrastRatio(colour, fill ?? page);
      return reached < 4.5 ? [`${sign} ${colour} on ${fill ?? page}: ${reached.toFixed(2)}`] : [];
    });
    expect([...new Set(faint)]).toEqual([]);
  });

  it("the rest of a long line keeps its fill and its colours", async () => {
    const screen = await shown(defaultTuiTheme);
    const roles = rolesOf(defaultTuiTheme);
    const code = rowWith(screen, "items.map(");
    expect(new Set(code.slice(1).map(({ fill }) => fill))).toEqual(new Set([roles.surface])); // behind the rail
    const change = rowWith(screen, "many more of them").slice(1); // behind the rail
    // All of these words are new, so they are lit; what stands before and behind them has the fill of the row.
    const isWord = change.map(({ sign }) => sign !== " ");
    const [from, to] = [isWord.indexOf(true), isWord.lastIndexOf(true) + 1];
    const fillsOf = (cells: readonly Cell[]) => new Set(cells.map(({ fill }) => fill));
    expect(fillsOf(change.slice(from, to))).toEqual(new Set([roles.addedWords]));
    expect(fillsOf([...change.slice(0, from), ...change.slice(to)])).toEqual(new Set([roles.added]));
    const link = rowWith(screen, "long/name/in/it)");
    expect(link.find(({ sign }) => sign === "/")!.colour).toBe(roles.muted);
    const quote = rowWith(screen, "of sixty columns");
    expect(quote.find(({ sign }) => /\w/u.test(sign))!.colour).toBe(roles.muted);
  });

  it("a link in a later row of a quotation, a heading or a list stands there once", async () => {
    const link = "[the guide](https://example.com/guide)";
    for (const sign of ["> ", "## ", "- [x] ", "1. ", ""]) {
      const text = `${sign}Words with \`code\` that fill the first row of a window with sixty columns, then ${link} and ${link} and some more of them behind it.`;
      const screen = await screenOf(
        <MessageLine
          theme={defaultTuiTheme}
          message={{ id: "a", role: "assistant", text }}
          columns={60}
          fullscreen
        />,
        60,
      );
      const words = screen
        .map((cells) =>
          cells
            .map(({ sign: letter }) => letter)
            .join("")
            .trim(),
        )
        .join(" ");
      expect(words.split("the guide").length - 1, words).toBe(2);
    }
  });
});
