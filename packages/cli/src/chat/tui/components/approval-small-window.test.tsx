/** The approval card in a window with few rows, as inside an editor: every card can be read and answered there. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { keyAlone, ownPromptTime } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { APPROVAL_WINDOW_TOO_SMALL, approvalCardRowBudget } from "./approval-card-layout.js";
import {
  cardsOfTheGate,
  SMALL_WINDOW_CARDS,
  type SmallWindowCard,
} from "./approval-small-window.test-helper.js";

const { render, cleanup } = createTrackedInkRenderer();
const ROWS = [8, 10, 12, 15, 20];
const COLUMNS = [40, 60, 80, 120];

let cards: Record<SmallWindowCard, TuiApprovalRequest>;
beforeAll(async () => {
  cards = await cardsOfTheGate();
});
beforeEach(() => ownPromptTime());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "gu");
/** The rows without colour and frame, so that a word that stands in two rows is still found. */
const lines = (frame: string): string[] =>
  frame
    .replace(ANSI, "")
    .replace(/[║╔╗╚╝═]/gu, " ")
    .split("\n");
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const packed = (text: string): string => text.replace(/\s+/gu, "");

/** The beginning of what each card asks about, and the words that only its choices have. */
const FIRST: Record<SmallWindowCard, string> = {
  "one line": "-const value20 = 20;",
  "many lines": "-const value10 = 10;",
  "new file": "+const value0 = 0;",
  command: "npm install left-pad",
  "long command": "node scripts/step-0.mjs",
  "web page": "https://docs.example.com",
  "file outside": "-milk",
  "whole file outside": "whole file replaced, 3 lines go",
  "several files": "one.jpg -> first.jpg",
  "sign-in": "Omega is paused",
};

async function open(
  name: SmallWindowCard,
  rows: number,
  columns: number,
  request: TuiApprovalRequest = cards[name],
) {
  const onDecide = vi.fn();
  const view = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      onDecide={onDecide}
      columns={columns}
      rows={rows}
      motion="off"
    />,
  );
  const screen = (): string => packed(lines(view.lastFrame() ?? "").join(" "));
  const press = async (key: string): Promise<void> => {
    vi.advanceTimersByTime(2_000);
    view.stdin.write(key);
    await keyAlone();
    vi.advanceTimersByTime(2_000);
    await pause(20);
  };
  await pause(20);
  return { view, onDecide, screen, press, rows: () => lines(view.lastFrame() ?? "") };
}

type Card = Awaited<ReturnType<typeof open>>;
/** One question with its choices below each other. Where it has no room, the older small card stands there. */
const isQuestion = (card: Card): boolean => card.screen().includes("❯");
/** What stands below an opened text while some of it was not on the screen yet: a yes that says so, or the marked line that shows more. */
const NOT_ALL_SEEN = /alsoto\d+lines?youhavenotseen|\d+(?:is|are)left|❯Showmore/u;
/** What a card says about the lines that have no room on it: in the place of every yes, or on a row of the older small card. */
const COUNTED = /Showtherestfirst,\d+morelines?|\+\d+[a-z]*lines?/u;

it("never takes a line away that a yes has counted as read when the keys of the choices appear", async () => {
  for (const [rows, columns] of ROWS.flatMap((most) =>
    COLUMNS.map((wide) => [most, wide] as const),
  )) {
    const card = await open("one line", rows, columns);
    const changed = (): boolean[] =>
      ["-const value20 = 20;", "+const value20 = 21;"].map((line) =>
        card.screen().includes(packed(line)),
      );
    const first = changed();
    const drawn = card.rows();
    expect(card.screen()).not.toContain("1yes");
    vi.advanceTimersByTime(2_000);
    await vi.waitFor(() => expect(card.screen()).toMatch(/❯|1yes|reviewhidden|escnoyes/u));
    await pause(20);
    expect(changed(), `${rows}x${columns}`).toEqual(first);
    // The question names no key, so nothing at all moves on it.
    if (isQuestion(card)) expect(card.rows(), `${rows}x${columns}`).toEqual(drawn);
    cleanup();
  }
});

it("the browser sign-in card never cuts its address: where it has no room it takes only a no", async () => {
  const card = await open("sign-in", 8, 40);
  expect(card.screen()).toContain(packed("sign-in page · https://example.test/in"));
  await card.press("1");
  expect(card.onDecide).not.toHaveBeenCalled();
  expect(card.screen()).toContain(packed("cannot approve while parts"));
  await card.press(String.fromCharCode(27));
  expect(card.onDecide.mock.calls).toEqual([["deny"]]);
});

const OUTSIDE = ["file outside", "whole file outside"] as const;

it.each(
  OUTSIDE.flatMap((name) =>
    ROWS.flatMap((rows) => COLUMNS.map((columns) => [name, rows, columns] as const)),
  ).filter(([name, rows, columns]) => !isTooSmallFor(name, rows, columns)),
)("%s the open folder: its whole path stands on the card at %ix%i, also behind `v`", async (name, rows, columns) => {
  const { standing } = cards[name];
  expect(standing!.at(-1)).toMatch(/^outside the open folder shop: \/.*\/notes\/todo\.txt$/u);
  const card = await open(name, rows, columns);
  const isThere = (): void => {
    for (const line of standing!) expect(card.screen()).toContain(packed(line));
  };
  isThere();
  vi.advanceTimersByTime(2_000);
  await pause(20);
  isThere();
  await card.press("v");
  isThere();
});

it.each(OUTSIDE)("%s: an ordinary path has its room in the smallest window", async (name) => {
  const where = "outside the open folder shop: /Users/ana/notes/todo.txt";
  const standing = [...cards[name].standing!.slice(0, -1), where];
  const card = await open(name, 8, 40, { ...cards[name], standing });
  vi.advanceTimersByTime(2_000);
  await pause(20);
  for (const line of standing) expect(card.screen()).toContain(packed(line));
  expect(card.screen()).not.toContain(packed("window too small"));
  await card.press("v");
  await readToTheEnd(card, 8);
  await card.press("q");
  await card.press("1");
  expect(card.onDecide.mock.calls).toEqual([["once"]]);
}, 30_000);

/** Page by page through the opened text: a jump to the end leaves lines unread. No page is higher than the window. */
async function readToTheEnd(card: Card, rows: number): Promise<number> {
  for (let page = 0; page < 80; page += 1) {
    expect(card.rows().length).toBeLessThanOrEqual(approvalCardRowBudget(rows));
    const before = card.screen();
    card.view.stdin.write(" ");
    for (let wait = 0; wait < 40 && card.screen() === before; wait += 1) await pause(10);
    if (card.screen() === before) return page; // space goes no further on the last page
  }
  throw new Error("the text has no end");
}

it("a path without room for all of it takes no yes", async () => {
  const card = cards["file outside"];
  const long = `outside the open folder shop: /${"long-folder-name/".repeat(12)}todo.txt`;
  const small = await open("file outside", 8, 40, { ...card, standing: [long] });
  await small.press("1");
  await small.press("2");
  expect(small.onDecide).not.toHaveBeenCalled();
  await small.press(String.fromCharCode(27));
  expect(small.onDecide.mock.calls).toEqual([["deny"]]);
  cleanup();
  const large = await open("file outside", 24, 40, { ...card, standing: [long] });
  expect(large.screen()).toContain(packed(long));
  await large.press("1");
  expect(large.onDecide.mock.calls).toEqual([["once"]]);
});

it("the card of a file outside opens on no", async () => {
  const card = await open("file outside", 20, 80);
  expect(card.screen()).toContain("❯No");
  await card.press("\r");
  await vi.waitFor(() => expect(card.onDecide.mock.calls).toEqual([["deny"]]));
});

it("no key is silent: a first yes shows the text, and a yes too early inside `v` says why nothing happened", async () => {
  const card = await open("many lines", 10, 80);
  await card.press("1");
  expect(card.onDecide).not.toHaveBeenCalled();
  expect(card.screen()).toMatch(/Yes,alsoto\d+linesyouhavenotseen/u);
  expect(card.screen()).toContain("❯Showmore");
  await card.press("q");
  expect(card.screen()).not.toMatch(NOT_ALL_SEEN);
  expect(card.screen()).toMatch(/❯Showtherestfirst,\d+morelines/u);
  card.view.stdin.write("v");
  await vi.waitFor(() => expect(card.screen()).toMatch(NOT_ALL_SEEN));
  card.view.stdin.write("1");
  await vi.waitFor(() => expect(card.screen()).toContain(packed("too early: press 1 again in a moment")));
  expect(card.screen()).not.toContain(packed("const value24 = 24;"));
  card.view.stdin.write("G");
  // What the yes for all edits covers stands behind the last line of the change.
  await vi.waitFor(() => expect(card.screen()).toContain(packed("settings files still ask.")));
  await keyAlone();
  expect(card.onDecide).not.toHaveBeenCalled();
});

// A change that `/undo` takes back can be allowed before all of it was read, because its yes says how much was not.
it.each([
  [8, 40],
  [8, 60],
  [10, 40],
  [10, 80],
])("a yes to lines that were not on the screen counts only where the screen says so, at %ix%i", async (rows, columns) => {
  const card = await open("many lines", rows, columns);
  await card.press("1");
  expect(card.onDecide).not.toHaveBeenCalled();
  const [saysSo, frame] = [/Yes,alsoto\d+linesyouhavenotseen/u.test(card.screen()), card.rows().join("\n")];
  await card.press("1");
  expect(card.onDecide.mock.calls, frame).toEqual(saysSo ? [["once"]] : []);
});

/** The sign-in address and the long path of a folder for tests have no room there, and then the card takes only a no. */
function isTooSmallFor(name: SmallWindowCard, rows: number, columns: number): boolean {
  return rows === 8 && columns === 40 && /sign-in|outside/u.test(name);
}

describe.each(SMALL_WINDOW_CARDS)("%s", (name) => {
  const sizes = ROWS.flatMap((rows) => COLUMNS.map((columns) => [rows, columns] as const));
  it.each(sizes.filter(([rows, columns]) => !isTooSmallFor(name, rows, columns)))(
    "keeps its choices and its first line on the screen at %ix%i, and counts the rest",
    async (rows, columns) => {
      const card = await open(name, rows, columns);
      vi.advanceTimersByTime(2_000);
      await pause(20);
      await vi.waitFor(() => expect(card.screen()).toMatch(/yes|resume|❯/iu));
      expect(card.rows().length).toBeLessThanOrEqual(approvalCardRowBudget(rows));
      expect(card.screen()).toContain(packed(FIRST[name]));
      const closed = card.screen();
      const isUnread = closed.includes("Showtherestfirst");
      const asQuestion = isQuestion(card);
      if (asQuestion) {
        expect(card.rows().filter((row) => /^\s*(?:❯ )?No\s*$/u.test(row))).toHaveLength(1);
        // No yes stands on the card before all that has to be read was on the screen.
        expect(card.rows().some((row) => /^\s*(?:❯ )?Yes/u.test(row))).toBe(!isUnread);
      } else expect(closed).toMatch(/[Ee]sc(?:no|deny)/u);
      expect(closed).not.toContain(packed(APPROVAL_WINDOW_TOO_SMALL.slice(0, 27)));
      await card.press("1");
      if (asQuestion) expect(card.onDecide).toHaveBeenCalledTimes(isUnread ? 0 : 1);
      if (card.onDecide.mock.calls.length === 0) {
        // Something that has to be read has no row here, and the card has said how much. The first yes shows all of it. Every
        // page fits the window, below each one stands what the next key does, and a yes behind the last page allows.
        expect(closed).toMatch(COUNTED);
        const [opened, frame] = [card.screen(), card.rows().join("\n")];
        expect(opened, frame).toMatch(/❯(?:Show|Yes|No)/u);
        await readToTheEnd(card, rows);
        expect(card.screen()).toMatch(/❯(?:Yes|No)/u);
        expect(card.screen()).not.toMatch(NOT_ALL_SEEN);
        expect(card.onDecide).not.toHaveBeenCalled();
        if (NOT_ALL_SEEN.test(opened)) {
          // The choices came only with the last page. A yes two seconds behind it is too early, and says so.
          await card.press("1");
          expect(card.onDecide).not.toHaveBeenCalled();
          expect(card.screen()).toContain(packed("too early: press 1 again"));
        }
        await card.press("1");
      }
      expect(card.onDecide.mock.calls).toEqual([["once"]]);
    },
    30_000,
  );
});
