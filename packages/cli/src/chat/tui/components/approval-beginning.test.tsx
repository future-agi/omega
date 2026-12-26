/**
 * A long change in the folder that `/undo` takes back is allowed at once, although only its beginning stands on the card. In
 * return the first line says how long all of it is and how much of it stands here, and every other change is read first.
 */
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeApprovalPreview } from "../../approval-edit-preview.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore, ownPromptTime } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { approvalCardRowBudget } from "./approval-card-layout.js";
import { layoutDetailRows, wrapApprovalPaint } from "./approval-card-text.js";
import {
  beginningOf,
  planQuestion,
  QUESTION_COLUMNS,
  type QuestionInput,
  type QuestionPlan,
} from "./approval-question.js";

vi.setConfig({ testTimeout: 30_000 });
const { render, cleanup } = createTrackedInkRenderer();
beforeEach(() => {
  ownPromptTime();
  noAnswerBefore();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

interface Change {
  /** The question as it stands above a change that has room. */
  readonly headline: string;
  readonly command: string;
  readonly detail: string;
}
const numbered = (count: number, sign: "+" | "-", name = "value"): string[] =>
  Array.from({ length: count }, (_, at) => `${sign}const ${name}${at + 1} = ${at + 1};`);
const NEW_FILE: Change = {
  headline: "Omega wants to write src/new.ts",
  command: "write src/new.ts",
  detail: ["@@ new file · 59 lines @@", ...numbered(59, "+")].join("\n"),
};
const WRITE_OVER: Change = {
  headline: "Omega wants to change src/a.ts",
  command: "write src/a.ts",
  detail: ["@@ -1,120 +1,59 @@", ...numbered(120, "-", "old"), ...numbered(59, "+")].join("\n"),
};
const EDIT: Change = {
  headline: "Omega wants to change src/a.ts",
  command: "edit src/a.ts",
  detail: [
    "@@ -10,7 +10,18 @@",
    " before 1",
    " before 2",
    " before 3",
    ...numbered(1, "-", "old"),
    ...numbered(12, "+"),
    " behind 1",
    " behind 2",
    " behind 3",
  ].join("\n"),
};
/** Each line takes several rows of a narrow window. */
const LONG_LINES: Change = {
  headline: "Omega wants to write notes.md",
  command: "write notes.md",
  detail: [
    "@@ new file · 40 lines @@",
    ...Array.from({ length: 40 }, (_, at) => `+${"word ".repeat(20)}${at + 1}`),
  ].join("\n"),
};
const changedLines = (detail: string): string[] =>
  detail.split("\n").filter((line) => /^[+-]/u.test(line));

const HINT = "Or write what it should do instead.";
const WIDER = "Yes, and all edits in shop in this chat";
const CHOICES: QuestionInput["choices"] = [
  { line: "once", text: "Yes", short: "Yes" },
  { line: "deny", text: "No", short: "No" },
  { line: "session", text: WIDER, short: "Yes, for this chat" },
];
const beginningFor = ({ command, detail }: Change): ReturnType<typeof beginningOf> =>
  beginningOf(detail, command.replace(/^\w+ /u, ""), command.startsWith("write "));

/** The plan of the closed card in a window of this size, as the card asks for it. */
function plan(change: Change, columns: number, rows: number, foot?: string): QuestionPlan {
  const width = Math.min(QUESTION_COLUMNS, columns - 2);
  return planQuestion({
    headline: change.headline,
    reasons: [],
    body: layoutDetailRows(change.detail, width - 2, true),
    diff: change.detail,
    more: false,
    choices: CHOICES,
    unread: true,
    beginning: beginningFor(change),
    foot,
    hint: HINT,
    columns,
    rows: approvalCardRowBudget(rows),
  });
}
const linesOf = ({ choices }: QuestionPlan): string[] => choices.map(({ line }) => line);
/** The number that the first line says. */
const said = (headline: string): number =>
  Number(/The first ([\d,]+):/u.exec(headline)?.[1]?.replaceAll(",", ""));
/** The changed lines that stand there. A line that takes more than one row begins with its sign only once. */
const drawn = (rows: readonly string[]): string[] => rows.filter((row) => /^[+-]/u.test(row));
const heightOf = ({ width, headline, body, choices, foot, gap }: QuestionPlan): number => {
  const rowsIn = (texts: readonly string[], columns: number): number =>
    texts.reduce((sum, text) => sum + wrapApprovalPaint(text || " ", columns).length, 0);
  return (
    headline.length +
    (body.length === 0 ? 0 : gap) +
    rowsIn(
      body.map(({ text }) => text),
      width - 2,
    ) +
    gap +
    rowsIn(
      choices.map(({ text }) => text),
      width - 2,
    ) +
    (foot === undefined ? 0 : gap + rowsIn([foot], width))
  );
};

describe("what stands on the card", () => {
  it.each([
    [80, 24, ["Omega wants to write src/new.ts, 59 lines. The first 13:"]],
    [110, 34, ["Omega wants to write src/new.ts, 59 lines. The first 23:"]],
    [60, 20, ["Omega wants to write src/new.ts, 59 lines. The first 9:"]],
    [40, 24, ["Omega wants to write src/new.ts, 59", "lines. The first 11:"]],
    [120, 60, ["Omega wants to write src/new.ts, 59 lines. The first 49:"]],
  ] as const)("of a new file, at %ix%i", (columns, rows, headline) => {
    const card = plan(NEW_FILE, columns, rows);
    expect(card.headline).toEqual(headline);
    // The row "New file, 59 lines" would say it a second time.
    expect(card.body.map(({ text }) => text)).toEqual(
      numbered(59, "+").slice(0, said(headline.join(" "))),
    );
    expect(card.choices).toEqual([
      { line: "once", text: "Yes" },
      { line: "deny", text: "No" },
      { line: "whole", text: "Show all 59 lines" },
    ]);
    expect(card.foot).toBe(HINT);
    expect(card.isBeginning && card.fits).toBe(true);
  });

  const over = "Omega wants to write over src/a.ts: 59";
  it.each([
    [80, 24, [`${over} new lines, 120 taken out. The first 11:`]],
    [110, 34, [`${over} new lines, 120 taken out. The first 22:`]],
    [60, 20, [`${over} new lines, 120`, "taken out. The first 7:"]],
    [40, 24, [over, "new lines, 120 taken out. The first 9:"]],
    [120, 60, [`${over} new lines, 120 taken out. The first 48:`]],
  ] as const)("of a file that is written over, at %ix%i", (columns, rows, headline) => {
    const card = plan(WRITE_OVER, columns, rows);
    expect(card.headline).toEqual(headline);
    expect(card.body.map(({ text }) => text)).toEqual([
      "@@ -1,120 +1,59 @@",
      ...numbered(120, "-", "old").slice(0, said(headline.join(" "))),
    ]);
    expect(card.choices.map(({ text }) => text)).toEqual(["Yes", "No", "Show the whole change"]);
  });

  it.each([
    [80, 22, ["Omega wants to change src/a.ts: 12 new lines, 1 taken out. The first 10:"]],
    [60, 20, ["Omega wants to change src/a.ts: 12 new lines, 1 taken out.", "The first 7:"]],
    [40, 22, ["Omega wants to change src/a.ts: 12 new", "lines, 1 taken out. The first 8:"]],
  ] as const)("of an edit, at %ix%i", (columns, rows, headline) => {
    const card = plan(EDIT, columns, rows);
    expect(card.headline).toEqual(headline);
    expect(card.body.map(({ text }) => text)).toEqual([
      "@@ -10,7 +10,18 @@",
      ...changedLines(EDIT.detail).slice(0, said(headline.join(" "))),
    ]);
    expect(card.choices.map(({ text }) => text)).toEqual(["Yes", "No", "Show the whole change"]);
  });

  it.each([
    [80, 24],
    [40, 24],
  ])(
    "an edit whose changed lines all have room without the hint has no beginning, at %ix%i",
    (columns, rows) => {
      const card = plan(EDIT, columns, rows);
      expect(card.isBeginning).toBe(false);
      expect(card.headline).toEqual([EDIT.headline]);
      expect(card.foot).toBeUndefined();
      expect(drawn(card.body.map(({ text }) => text))).toEqual(changedLines(EDIT.detail));
      expect(card.choices.at(-1)?.text).toBe("Show the whole text, 6 more lines");
      expect(linesOf(card)).toEqual(["once", "deny", "session", "whole"]);
    },
  );

  it.each([
    [110, 34],
    [120, 60],
  ])("a change that has room stands there as ever, at %ix%i", (columns, rows) => {
    const card = plan(EDIT, columns, rows);
    expect(card.isBeginning).toBe(false);
    expect(card.headline).toEqual([EDIT.headline]);
    expect(card.body.map(({ text }) => text)).toEqual(EDIT.detail.split("\n"));
    expect(linesOf(card)).toEqual(["once", "deny", "session"]);
  });

  it("the number is the number of changed lines that stand there, at every size and beside every line of Omega's own", () => {
    let beginnings = 0;
    for (const change of [NEW_FILE, WRITE_OVER, EDIT, LONG_LINES])
      for (const columns of [24, 40, 59, 60, 79, 80, 110, 140])
        for (let rows = 6; rows <= 62; rows += 1)
          for (const foot of [undefined, "1: yes", "one word behind the other ".repeat(5).trim()]) {
            const card = plan(change, columns, rows, foot);
            const at = `${change.command} at ${columns}x${rows}, foot: ${foot}`;
            if (!card.fits) continue;
            expect(heightOf(card), at).toBeLessThanOrEqual(approvalCardRowBudget(rows));
            if (!card.isBeginning) {
              expect(card.headline.join(" "), at).toBe(change.headline);
              // No yes stands beside a change that is cut without saying so.
              if (card.hiddenChanged > 0) expect(linesOf(card), at).toEqual(["rest", "deny"]);
              continue;
            }
            beginnings += 1;
            const lines = drawn(card.body.map(({ text }) => text));
            expect(lines.length, at).toBe(said(card.headline.join(" ")));
            expect(lines.length, at).toBeGreaterThanOrEqual(3);
            expect(lines.length + card.hiddenChanged, at).toBe(changedLines(change.detail).length);
            changedLines(change.detail)
              .slice(0, lines.length)
              .forEach((line, index) =>
                expect(line.startsWith(lines[index]!.trimEnd()), at).toBe(true),
              );
            if (/taken out/u.test(card.headline.join(" ")))
              expect(
                lines.some((line) => line.startsWith("-")),
                at,
              ).toBe(true);
            expect(linesOf(card), at).toEqual(["once", "deny", "whole"]);
          }
    expect(beginnings).toBeGreaterThan(500);
  });
});

describe("the words", () => {
  const words = (command: string, lines: readonly string[]): string | undefined =>
    beginningFor({ headline: "", command, detail: lines.join("\n") })?.headline(3);
  const hunk = "@@ -1,9 +1,9 @@";
  it.each([
    ["write a.ts", ["@@ new file · 1 line @@", "+a"], "write a.ts, 1 line"],
    ["write a.ts", [hunk, ...numbered(1, "+")], "change a.ts: 1 new line"],
    ["edit a.ts", [hunk, ...numbered(1, "-")], "change a.ts: 1 line taken out"],
    ["edit a.ts", [hunk, ...numbered(5, "-")], "change a.ts: 5 lines taken out"],
    ["write a.ts", [hunk, ...numbered(5, "-")], "write over a.ts: 5 lines taken out"],
    [
      "write a.ts",
      [hunk, ...numbered(2, "-"), ...numbered(1_200, "+")],
      "write over a.ts: 1,200 new lines, 2 taken out",
    ],
    // The card of the gate has no comma in this number.
    [
      "write a.ts",
      ["@@ new file · 1234 lines @@", ...numbered(1_234, "+")],
      "write a.ts, 1,234 lines",
    ],
  ] as const)("%s, case %#", (command, lines, says) => {
    expect(words(command, lines)).toBe(`Omega wants to ${says}. The first 3:`);
  });

  it.each([
    ["a line that is longer than 300 letters", [hunk, ...numbered(40, "+"), `+${"x".repeat(300)}`]],
    [
      "a note of Omega's",
      ["! this edit does not match the file as it stands", ...numbered(40, "+")],
    ],
    [
      "several edits that were not compared with the file",
      ["@@ edit 1 of 2 @@", ...numbered(40, "+")],
    ],
    ["an edit of every place", ["@@ every occurrence @@", ...numbered(40, "+")]],
    [
      "a file that is too large to compare",
      ["@@ rewrites the file · 9000 → 8000 lines (too large to diff here) @@"],
    ],
    [
      "a new file whose lines are not all there",
      ["@@ new file · 41 lines @@", ...numbered(40, "+")],
    ],
  ] as const)("%s has no beginning that is enough", (_what, lines) => {
    expect(words("write a.ts", lines)).toBeUndefined();
  });
});

const ESC = String.fromCharCode(27);
const ENTER = "\r";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const SHIFT_TAB = `${ESC}[Z`;
const CTRL_O = "\u000f";
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than a digit or a `v` waits to be alone. */
const ALONE = 900;
const ENTER_ALONE = 600;

const asked = (change: Change, more: Partial<TuiApprovalRequest> = {}): TuiApprovalRequest => ({
  id: change.command,
  command: change.command,
  detail: change.detail,
  risk: "moderate",
  kind: "file_edit",
  factor: "file_edit",
  workspaceContained: true,
  fromLocalGate: true,
  allowedDecisions: ["deny", "once", "session"],
  yes: {
    place: "shop",
    brief: "all edits in shop",
    again: "all edits, new files and renames in shop, in this chat",
    takesBack: true,
  },
  ...more,
});
const LONG = asked(NEW_FILE);
const SHORT = asked({
  headline: "",
  command: "write src/short.ts",
  detail: ["@@ new file · 3 lines @@", ...numbered(3, "+")].join("\n"),
});

async function show(request: TuiApprovalRequest, columns = 60, rows = 20, draft = "") {
  const onDecide = vi.fn();
  const element = (wide: number, high: number): ReactElement => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      onDecide={onDecide}
      columns={wide}
      rows={high}
      draft={() => draft}
      motion="off"
    />
  );
  const view = render(element(columns, rows));
  await pause(20);
  vi.advanceTimersByTime(2_000);
  const rowsNow = (): string[] => (view.lastFrame() ?? "").replace(ANSI, "").split("\n");
  return {
    rows: rowsNow,
    frame: () => rowsNow().join(" ").replace(/\s+/gu, " "),
    decided: () => onDecide.mock.calls.map(([decision]) => decision as TuiApprovalDecision),
    press: async (key: string, after = 0, then = 20): Promise<void> => {
      vi.advanceTimersByTime(after);
      view.stdin.write(key);
      await pause(then);
    },
    resize: async (wide: number, high: number): Promise<void> => {
      view.rerender(element(wide, high));
      await pause(20);
    },
  };
}
type Shown = Awaited<ReturnType<typeof show>>;
const drawnOn = (card: Shown): string[] => drawn(card.rows().map((row) => row.trimStart()));

/** The whole text is open and some of it was never there: nothing is decided, and the line is marked that shows more. */
function expectOpened(card: Shown): void {
  expect(card.decided()).toEqual([]);
  expect(card.frame()).toContain("Nothing has run yet");
  const left = 59 - drawnOn(card).length;
  expect(card.frame()).toContain(`Yes, also to ${left} lines you have not seen No ❯ Show more`);
}

describe("the keys", () => {
  it.each([
    [80, 24, 13],
    [110, 34, 23],
    [60, 20, 9],
    [40, 24, 11],
    [120, 60, 49],
  ])("the card draws what was planned, at %ix%i", async (columns, rows, count) => {
    const card = await show(LONG, columns, rows);
    expect(card.frame()).toContain(
      `Omega wants to write src/new.ts, 59 lines. The first ${count}:`,
    );
    expect(drawnOn(card)).toEqual(numbered(59, "+").slice(0, count));
    expect(card.frame()).toContain(`❯ Yes No Show all 59 lines ${HINT}`);
    expect(card.frame()).not.toMatch(/New file|all edits/u);
    expect(card.rows().length).toBeLessThanOrEqual(approvalCardRowBudget(rows));
  });

  // As on a card that holds all of its change.
  it.each([
    ["Enter", ENTER, ENTER_ALONE, "once"],
    ["1", "1", ALONE, "once"],
    ["Esc", ESC, ENTER_ALONE, "deny"],
  ] as const)(
    "%s answers a long change as it answers a short one",
    async (_name, key, then, answer) => {
      for (const request of [SHORT, LONG]) {
        const card = await show(request);
        expect(card.frame()).toContain("❯ Yes No");
        await card.press(key, 0, then);
        expect(card.decided(), request.command).toEqual([answer]);
        cleanup();
        noAnswerBefore();
      }
    },
  );

  it("an Enter that is held down is one yes, and no key behind it is a second answer", async () => {
    const card = await show(LONG);
    for (let press = 0; press < 12; press += 1) await card.press(ENTER, 40);
    await card.press("1", 40, ALONE);
    expect(card.decided()).toEqual(["once"]);
  });

  it("with a message in the box Enter chooses nothing, and the number goes on being the number of lines that stand there", async () => {
    for (const [columns, rows] of [
      [60, 20],
      [80, 24],
      [40, 24],
    ] as const) {
      const card = await show(LONG, columns, rows, "and then");
      await card.press(ENTER, 0, ENTER_ALONE);
      expect(card.decided()).toEqual([]);
      expect(card.frame()).toContain("You were typing, so nothing was");
      expect(card.frame()).toContain("Show all 59 lines");
      expect(drawnOn(card).length, `${columns}x${rows}`).toBe(said(card.frame()));
      cleanup();
      noAnswerBefore();
    }
  });

  // At these heights three lines have room, and with a line of Omega's own below them fewer.
  it.each([
    [80, 10],
    [60, 10],
    [60, 11],
    [40, 11],
  ])(
    "1 is a yes at %ix%i too, where its own notice would take the room of the lines",
    async (columns, rows) => {
      const card = await show(LONG, columns, rows);
      expect(card.frame()).toContain("The first ");
      await card.press("1", 0, 100);
      expect(card.frame()).toContain("Show all 59 lines");
      await pause(ALONE);
      expect(card.decided()).toEqual(["once"]);
    },
  );

  it.each([
    ["2", "2", LONG],
    ["3", "3", asked(NEW_FILE, { allowedDecisions: ["deny", "once", "session", "always"] })],
    ["Shift+Tab", SHIFT_TAB, LONG],
  ] as const)("%s, the key of a wider yes, shows the text", async (_name, key, request) => {
    const card = await show(request);
    expect(card.frame()).not.toMatch(/all edits|after I close/u);
    await card.press(key, 0, ALONE);
    expectOpened(card);
  });

  it("no wider yes stands there before all of it was read, and then every one does", async () => {
    const card = await show(LONG, 80, 24);
    await card.press("2", 0, ALONE);
    for (let page = 0; card.frame().includes("Show more"); page += 1) {
      expect(page).toBeLessThan(20);
      expect(card.frame()).not.toContain("all edits");
      await card.press(" ", 0, 30);
    }
    expect(drawnOn(card)).toContain("+const value59 = 59;");
    expect(card.frame()).toContain(`❯ Yes No ${WIDER}`);
    await card.press("q");
    // Now it is the card of a change that was read: nothing is counted in its first line.
    expect(card.frame()).not.toContain("The first");
    expect(card.frame()).toContain(WIDER);
    expect(card.decided()).toEqual([]);
  });

  it("Down is the no, and one more shows all of it", async () => {
    const card = await show(LONG);
    await card.press(DOWN, 200);
    expect(card.frame()).toContain("Yes ❯ No Show all 59 lines");
    await card.press(DOWN, 200);
    expect(card.frame()).toContain("Yes No ❯ Show all 59 lines");
    await card.press(ENTER, 200, ENTER_ALONE);
    expectOpened(card);
    cleanup();

    noAnswerBefore();
    const other = await show(LONG);
    await other.press(DOWN, 200);
    await other.press(DOWN, 200);
    await other.press(UP, 200);
    await other.press(ENTER, 200, ENTER_ALONE);
    expect(other.decided()).toEqual(["deny"]);
  });

  it("an Enter that is held down on the line that shows all of it answers nothing", async () => {
    const card = await show(LONG);
    await card.press(DOWN, 200);
    await card.press(DOWN, 200);
    for (let press = 0; press < 20; press += 1) await card.press(ENTER, 40);
    await pause(ENTER_ALONE);
    expect(card.decided()).toEqual([]);
  });

  it.each([
    ["v", "v"],
    ["ctrl-o", CTRL_O],
  ])("%s opens the text to read it: an Enter goes on in it and is no yes", async (_name, key) => {
    const card = await show(LONG);
    await card.press(key, 0, ALONE);
    expectOpened(card);
    const before = drawnOn(card);
    await card.press(ENTER, 1_500, ENTER_ALONE);
    expect(card.decided()).toEqual([]);
    expect(drawnOn(card)).not.toEqual(before);
  });

  it("Esc goes back from the text to the same card, and the next one is the no", async () => {
    const card = await show(LONG);
    const closed = card.frame();
    await card.press("2", 0, ALONE);
    await card.press(ESC, 500, 200);
    expect(card.frame()).toBe(closed);
    expect(card.decided()).toEqual([]);
    await card.press(ESC, 1_000, 200);
    expect(card.decided()).toEqual(["deny"]);
  });
});

describe("another size of the window", () => {
  it("changes the lines and the number together, and Enter goes on being the yes", async () => {
    const card = await show(LONG);
    for (const [columns, rows, count] of [
      [80, 24, 13],
      [40, 24, 11],
      [60, 20, 9],
    ] as const) {
      await card.resize(columns, rows);
      expect(said(card.frame())).toBe(count);
      expect(drawnOn(card)).toHaveLength(count);
    }
    await card.press(ENTER, 0, ENTER_ALONE);
    expect(card.decided()).toEqual(["once"]);
  });

  it("shows all of it where it has room, without a number", async () => {
    const card = await show(LONG);
    await card.resize(120, 70);
    expect(card.frame()).toContain("Omega wants to write src/new.ts New file, 59 lines");
    expect(drawnOn(card)).toEqual(numbered(59, "+"));
    expect(card.frame()).toContain(`❯ Yes No ${WIDER} ${HINT}`);
  });

  it("a 1 that was pressed before the window got too low for the beginning is no yes", async () => {
    const card = await show(LONG);
    await card.press("1", 0, 100);
    await card.resize(60, 6);
    await pause(ALONE);
    expect(card.decided()).toEqual([]);
  });

  it("a 1 that was pressed for the text is no yes to the beginning that came in its place", async () => {
    const card = await show(LONG, 60, 6);
    expect(card.frame()).not.toContain("The first");
    await card.press("1", 0, 100);
    await card.resize(60, 20);
    await pause(ALONE);
    expect(card.frame()).toContain("The choices had only just changed");
    expect(said(card.frame())).toBe(drawnOn(card).length);
    expect(card.decided()).toEqual([]);
    await card.press(ENTER, 600, ENTER_ALONE);
    expect(card.decided()).toEqual([]);
    await card.press(ENTER, 3_100, ENTER_ALONE);
    expect(card.decided()).toEqual(["once"]);
  });
});

describe("a long change that is read first", () => {
  const { takesBack: _takesBack, ...noWayBack } = LONG.yes!;
  const lines = numbered(59, "+");
  const written = (body: readonly string[]): Partial<TuiApprovalRequest> => ({
    detail: ["@@ new file · 59 lines @@", ...body].join("\n"),
  });
  const added = ["@@ -1,0 +1,30 @@", ...numbered(30, "+")];
  it.each([
    ["nothing takes it back", LONG, { yes: noWayBack }],
    ["programs load the file by themselves", LONG, { yes: { ...LONG.yes, loadedAlone: true } }],
    [
      "Omega asks about it each time",
      LONG,
      { yes: { ...LONG.yes, always: "programs start from this file" } },
    ],
    ["it lies outside the folder", LONG, { workspaceContained: false }],
    ["another computer or a helper asks", LONG, { fromLocalGate: false }],
    ["private data was read before", LONG, { factor: "trifecta_egress" }],
    ["a secret in it is masked", LONG, { maskedSpanCount: 1 }],
    [
      "it holds a sign that cannot be seen",
      LONG,
      written([...lines.slice(0, 58), "+const a\u200b = 1;"]),
    ],
    [
      "one of its lines is longer than 300 letters",
      LONG,
      written([...lines.slice(0, 58), `+${"x".repeat(300)}`]),
    ],
    [
      "Omega does not show all of it",
      LONG,
      { detail: [...added, "… +40 more diff lines"].join("\n") },
    ],
    [
      "there is a note about it",
      asked(EDIT),
      { detail: ["! this edit does not match the file", ...added].join("\n") },
    ],
    [
      "lines go, and none of them stands on the card",
      asked(EDIT),
      { detail: [...added, "@@ -40,5 +70,0 @@", ...numbered(5, "-", "old")].join("\n") },
    ],
  ] as const)("because %s", async (_why, request, more) => {
    const card = await show({ ...request, ...more });
    expect(card.frame()).toMatch(/Show the (?:rest|whole text) first/u);
    expect(card.frame()).not.toMatch(/The first \d|\bYes\b/u);
    await card.press("1", 0, ALONE);
    expect(card.decided()).toEqual([]);
    expect(card.frame()).toContain("Nothing has run yet");
  });

  it("because fewer than three of its lines have room", async () => {
    const card = await show(
      asked({
        headline: "",
        command: "write notes.md",
        detail: [
          "@@ new file · 20 lines @@",
          ...Array.from({ length: 20 }, () => `+${"word ".repeat(50)}`),
        ].join("\n"),
      }),
      40,
      20,
    );
    expect(card.frame()).toMatch(/Show the rest first/u);
    expect(card.frame()).not.toMatch(/The first \d|\bYes\b/u);
    await card.press("1", 0, ALONE);
    expect(card.decided()).toEqual([]);
  });

  it("because the window has room only for the older small card", async () => {
    const card = await show(LONG, 60, 6);
    expect(card.frame()).not.toContain("The first");
    expect(card.frame()).toMatch(/\+\d+ lines/u);
    await card.press("1", 0, ALONE);
    expect(card.decided()).toEqual([]);
  });
});

it("a removed line that begins with two dashes stands in the change like any other, so it is counted", () => {
  const before = "-- only admins may read this\nselect * from users;\n";
  const preview = writeApprovalPreview("q.sql", before, "select * from users;\n");
  expect(preview.split("\n")).toContain("--- only admins may read this");
  expect(beginningOf(preview, "q.sql", true)?.headline(1)).toContain("1 line taken out");
});
