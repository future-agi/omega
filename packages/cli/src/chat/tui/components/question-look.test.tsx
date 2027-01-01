/**
 * How the questions of Omega look, read back cell by cell from a real terminal screen: one surface from edge to edge, the changed words
 * lit, the plate only while Enter takes the marked line, and every letter readable. Their words and keys are tested elsewhere.
 */
import { Terminal, type IBufferCell } from "@xterm/headless";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insideMargins, marginOf, surfaceEdge, surfaceWidth } from "../page.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { contrastRatio, fixedColourHex } from "../readable-palette.js";
import type { TuiApprovalRequest } from "../types.js";

const savedForceColor = vi.hoisted(() => {
  // chalk looks once, when it is loaded, whether colours are wanted.
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});
const { cleanup, render } = await import("ink-testing-library");
const theme = await import("../theme.js");
const { ApprovalOverlay } = await import("./ApprovalOverlay.js");
const { ElicitationForm } = await import("./ElicitationForm.js");

vi.setConfig({ testTimeout: 20_000 });
beforeEach(noAnswerBefore);
afterEach(() => {
  cleanup();
  theme.setAutoThemeBackground(undefined);
  theme.setTuiColourDepth("truecolor");
});
afterAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});

interface Cell {
  readonly sign: string;
  readonly colour: string | undefined;
  readonly fill: string | undefined;
  readonly isReversed: boolean;
  readonly isUnderlined: boolean;
}
const colourOf = (cell: IBufferCell, which: "Fg" | "Bg"): string | undefined => {
  const value = cell[`get${which}Color`]();
  if (cell[`is${which}RGB`]()) return `#${value.toString(16).padStart(6, "0")}`;
  return cell[`is${which}Palette`]() && value >= 16 ? fixedColourHex(value) : undefined;
};

/** The frame as the terminal shows it. A row that is longer than the window would take two rows there. */
async function screenOf(frame: string, columns: number): Promise<readonly (readonly Cell[])[]> {
  const count = frame.split("\n").length;
  const terminal = new Terminal({
    cols: columns,
    rows: Math.max(2, count),
    allowProposedApi: true,
    convertEol: true,
  });
  await new Promise<void>((resolve) => terminal.write(frame, resolve));
  const { active } = terminal.buffer;
  expect(active.length, "no row is longer than the window").toBeLessThanOrEqual(Math.max(2, count));
  const screen = Array.from({ length: count }, (_row, y) =>
    Array.from({ length: columns }, (_cell, x): Cell => {
      const cell = active.getLine(y)!.getCell(x)!;
      return {
        sign: cell.getChars() || " ",
        colour: colourOf(cell, "Fg"),
        fill: colourOf(cell, "Bg"),
        isReversed: cell.isInverse() !== 0,
        isUnderlined: cell.isUnderline() !== 0,
      };
    }),
  );
  terminal.dispose();
  return screen;
}
const wordsOf = (row: readonly Cell[]): string =>
  row
    .map(({ sign }) => sign)
    .join("")
    .trimEnd();
const rowWith = (screen: readonly (readonly Cell[])[], words: string): readonly Cell[] => {
  const row = screen.find((cells) => wordsOf(cells).includes(words));
  if (row === undefined)
    throw new Error(`no row with ${words} in\n${screen.map(wordsOf).join("\n")}`);
  return row;
};
const fillOf = (row: readonly Cell[]): string | undefined => row.at(marginOf(row.length))?.fill;
/** The words on another fill than the one at the beginning of their row. */
const litIn = (row: readonly Cell[], fill: string | undefined): string =>
  row
    .filter((cell) => cell.fill === fill)
    .map(({ sign }) => sign)
    .join("");
function tooFaint(screen: readonly (readonly Cell[])[]): readonly string[] {
  return screen.flat().flatMap(({ sign, colour, fill }) => {
    if (sign === " " || fill === undefined) return [];
    if (colour === undefined) return [`${sign} has the terminal's own colour on ${fill}`];
    const reached = contrastRatio(colour, fill);
    return reached < 4.5 ? [`${sign} ${colour} on ${fill}: ${reached.toFixed(2)}`] : [];
  });
}

const CHANGE = [
  "@@ -1,9 +1,10 @@",
  ' import { getPrices } from "./prices.js";',
  '+import { withCoupon } from "./coupon.js";',
  " ",
  "-export async function total(items) {",
  "+export async function total(items, code) {",
  "   const prices = await getPrices(items.map((item) => item.id));",
  "   let sum = 0;",
  "-  return sum;",
  "+  return withCoupon(sum, code);",
  " }",
].join("\n");
const EDIT: TuiApprovalRequest = {
  id: "edit",
  command: "edit src/cart.js",
  detail: CHANGE,
  risk: "high",
  factor: "file_edit",
  kind: "file_edit",
  origin: "foreground",
  allowedDecisions: ["once", "session", "deny"],
  yes: { place: "shop", again: "all edits in shop, in this chat", brief: "all edits in shop" },
};
const PAGE: TuiApprovalRequest = {
  ...EDIT,
  id: "page",
  command: "write index.html",
  detail: [
    "@@ new file · 5 lines @@",
    "+<!DOCTYPE html>",
    '+<h1 class="name">Cafe Linde</h1>',
    "+<style>",
    "+  body { margin: 2rem; }",
    "+</style>",
  ].join("\n"),
};
const COMMAND: TuiApprovalRequest = {
  id: "install",
  command: "npm install better-sqlite3",
  risk: "high",
  factor: "shell",
  kind: "command",
  origin: "foreground",
  allowedDecisions: ["once", "deny"],
  yes: {
    place: "shop",
    warns: "this installs packages, and what they bring can run on this computer",
  },
};
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function cardOf(
  request: TuiApprovalRequest,
  columns: number,
  rows: number,
  look = theme.defaultTuiTheme,
) {
  const view = render(
    <ApprovalOverlay
      theme={look}
      request={request}
      columns={columns}
      rows={rows}
      draft={() => ""}
      onStrayInput={() => undefined}
      onDecide={() => undefined}
    />,
  );
  // The window of the test library has 100 columns.
  Object.defineProperty(view.stdout, "columns", { value: columns, configurable: true });
  return { ...view, screen: () => screenOf(view.lastFrame() ?? "", columns) };
}
/** Longer than a new card waits before Enter counts. */
const READY = 1_600;

describe.each([
  ["dark", theme.defaultTuiTheme],
  ["light", theme.lightTuiTheme],
] as const)("a question on a surface, %s", (_name, look) => {
  const roles = theme.rolesOf(look);

  it.each([100, 60, 40])(
    "%i columns: one surface from edge to edge, and every letter reads",
    async (columns) => {
      for (const request of [EDIT, PAGE, COMMAND]) {
        const card = cardOf(request, columns, 44, look);
        await wait(READY);
        const screen = (await card.screen()).filter((row) =>
          row.some(({ fill }) => fill !== undefined),
        );
        expect(screen.length).toBeGreaterThan(6);
        const [from, until] = [surfaceEdge(columns), surfaceEdge(columns) + surfaceWidth(columns)];
        for (const row of screen) {
          expect(row.slice(0, from).some(({ fill }) => fill !== undefined)).toBe(false);
          expect(
            row.slice(from, until).every(({ fill }) => fill !== undefined),
            wordsOf(row),
          ).toBe(true);
          expect(row.slice(until).some(({ fill }) => fill !== undefined)).toBe(false);
          // Only the mark and the star of the title stand beside the column of the words.
          expect(wordsOf(row).slice(0, marginOf(columns)).trim()).toMatch(
            /^(?:✦|❯)?$/u,
          );
          expect(wordsOf(row).length).toBeLessThanOrEqual(
            marginOf(columns) + insideMargins(columns),
          );
        }
        expect(tooFaint(screen)).toEqual([]);
        card.unmount();
      }
    },
  );

  it("lights the words that are different, and no word of a line that is new", async () => {
    const card = cardOf(EDIT, 100, 44, look);
    await wait(READY);
    const screen = await card.screen();
    expect(litIn(rowWith(screen, "total(items, code)"), roles.addedWords)).toBe(", code");
    expect(litIn(rowWith(screen, "return sum;"), roles.removedWords)).toBe("sum");
    expect(litIn(rowWith(screen, "return withCoupon"), roles.addedWords)).toBe(
      "withCoupon(sum, code)",
    );
    expect(litIn(rowWith(screen, "import { withCoupon }"), roles.addedWords)).toBe("");
    expect(fillOf(rowWith(screen, "import { withCoupon }"))).toBe(roles.added);
    expect(fillOf(rowWith(screen, "total(items) {"))).toBe(roles.removed);
    expect(fillOf(rowWith(screen, "let sum = 0;"))).toBe(roles.surface);
  });

  it("a new file is no wall of green: only its signs are, and its words have the colours of a page", async () => {
    const card = cardOf(PAGE, 100, 44, look);
    await wait(READY);
    const screen = await card.screen();
    const colourOfWord = (row: readonly Cell[], word: string): string | undefined =>
      row[wordsOf(row).indexOf(word)]?.colour;
    for (const words of ["<!DOCTYPE html>", "<h1 class", "<style>", "body {", "</style>"]) {
      const row = rowWith(screen, words);
      expect(
        new Set(row.map(({ fill }) => fill).filter((fill) => fill !== undefined)),
        words,
      ).toEqual(new Set([roles.surface]));
      expect(colourOfWord(row, "+"), words).toBe(look.success);
      expect(colourOfWord(row, words.trim().slice(0, 1)), words).not.toBe(look.success);
    }
    const heading = rowWith(screen, "<h1 class");
    expect(
      new Set(["h1", "class", '"name"', "Cafe"].map((word) => colourOfWord(heading, word))).size,
    ).toBe(4);
    const rule = rowWith(screen, "body {");
    expect(new Set(["body", "margin", "2rem"].map((word) => colourOfWord(rule, word))).size).toBe(
      3,
    );
    expect(tooFaint(screen)).toEqual([]);
  });

  it("the plate comes when Enter counts, goes while words stand there, and nothing moves for it", async () => {
    const card = cardOf(COMMAND, 100, 44, look);
    await wait(120);
    const early = await card.screen();
    expect(wordsOf(rowWith(early, "❯ No"))).toBe(`${" ".repeat(marginOf(100) - 2)}❯ No`);
    expect(fillOf(rowWith(early, "❯ No"))).toBe(roles.surface);
    await vi.waitFor(
      async () => expect(fillOf(rowWith(await card.screen(), "❯ No"))).toBe(roles.plate),
      5_000,
    );
    // Every word stays where it was.
    const now = await card.screen();
    expect(wordsOf(rowWith(now, "❯ No"))).toMatch(/^ *❯ No$/u);
    expect(now.map(wordsOf)).toEqual(
      early.map(wordsOf),
    );
    await wait(READY);
    card.stdin.write("use pnpm");
    await vi.waitFor(
      async () => expect(rowWith(await card.screen(), "› use pnpm")).toBeDefined(),
      5_000,
    );
    const written = await card.screen();
    expect(written.flat().some(({ fill }) => fill === roles.plate)).toBe(false);
    // The one sign that is left stands before the own words, and no choice has it.
    expect(written.map(wordsOf).filter((row) => row.includes("❯"))).toEqual([]);
    expect(written.map(wordsOf).filter((row) => row.includes("›"))).toEqual([
      wordsOf(rowWith(written, "› use pnpm")),
    ]);
    expect(written).toHaveLength(early.length);
  });
});

it("says how many lines come and go behind the title, and in the text where the title has no room for it", async () => {
  const wide = cardOf(EDIT, 100, 44);
  await wait(200);
  expect(wordsOf(rowWith(await wide.screen(), "wants to change"))).toMatch(
    /^ *✦ +Omega wants to change src\/cart\.js {2}3 lines added, 2 removed$/u,
  );
  wide.unmount();
  const narrow = cardOf(EDIT, 60, 44);
  await wait(200);
  expect(wordsOf(rowWith(await narrow.screen(), "wants to change"))).toMatch(
    /^ *✦ Omega wants to change src\/cart\.js {2}\+3 −2$/u,
  );
  narrow.unmount();
  const least = cardOf(EDIT, 40, 44);
  await wait(200);
  expect(wordsOf(rowWith(await least.screen(), "+3 −2"))).toBe("  src/cart.js  +3 −2");
});

it("where no surface can be drawn: a frame, the marked line reversed, and a line under the words that are different", async () => {
  const card = cardOf(EDIT, 80, 44, theme.plainTuiTheme);
  await wait(READY);
  const screen = await card.screen();
  expect(screen.flat().every(({ fill }) => fill === undefined)).toBe(true);
  expect(screen.filter((row) => /^ [┌└]─+[┐┘]$/u.test(wordsOf(row)))).toHaveLength(2);
  expect(
    rowWith(screen, "❯ No")
      .slice(4, 70)
      .every(({ isReversed }) => isReversed),
  ).toBe(true);
  const lined = rowWith(screen, "return withCoupon").filter(({ isUnderlined }) => isUnderlined);
  expect(lined.map(({ sign }) => sign).join("")).toBe("withCoupon(sum, code)");
});

it("where no surface can be drawn, a new file goes on having the colour of new lines", async () => {
  const card = cardOf(PAGE, 80, 44, theme.plainTuiTheme);
  await wait(READY);
  const page = rowWith(await card.screen(), "Cafe Linde");
  card.unmount();
  const change = cardOf(EDIT, 80, 44, theme.plainTuiTheme);
  await wait(READY);
  const added = rowWith(await change.screen(), "import { withCoupon }");
  const colourAt = (row: readonly Cell[], word: string): string | undefined =>
    row[wordsOf(row).indexOf(word)]?.colour;
  expect(colourAt(page, "Cafe")).toBe(colourAt(added, "import"));
});

it("a form of a connector has its answers in one column, and one that is long goes on below its beginning", async () => {
  const view = render(
    <ElicitationForm
      theme={theme.defaultTuiTheme}
      columns={60}
      request={
        {
          id: "f",
          serverName: "jira",
          message: "Which project should the ticket go to, and is it urgent for somebody?",
          fields: [
            { name: "project", title: "Project", kind: "string", required: true },
            { name: "urgent", title: "Urgent", kind: "boolean", required: false },
          ],
        } as Parameters<typeof ElicitationForm>[0]["request"]
      }
      onSubmit={() => undefined}
      onDecline={() => undefined}
      onCancel={() => undefined}
    />,
  );
  await wait(200);
  view.stdin.write("\u001b[B");
  await wait(200);
  view.stdin.write("\u001b[A");
  await wait(200);
  view.stdin.write("the shop of the south, the shop of the north, and the shop");
  await vi.waitFor(
    async () =>
      expect(wordsOf(rowWith(await screenOf(view.lastFrame() ?? "", 60), "north"))).toMatch(
        /^ {20} ?\S/u,
      ),
    5_000,
  );
  const screen = await screenOf(view.lastFrame() ?? "", 60);
  expect(tooFaint(screen)).toEqual([]);
  const column = marginOf(60) + 18;
  expect(wordsOf(rowWith(screen, "Project")).indexOf("the shop")).toBe(column);
  expect(wordsOf(rowWith(screen, "Urgent")).indexOf("[ ] no")).toBe(column);
  expect(screen.map(wordsOf).join(" ").replace(/\s+/gu, " ")).toContain(
    "is it urgent for somebody?",
  );
});
