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
    expect(card.screen()).not.toContain("1yes");
    vi.advanceTimersByTime(2_000);
    await vi.waitFor(() => expect(card.screen()).toMatch(/1yes|reviewhidden|escnoyes/u));
    await pause(20);
    expect(changed(), `${rows}x${columns}`).toEqual(first);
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
async function readToTheEnd(card: Awaited<ReturnType<typeof open>>, rows: number): Promise<void> {
  for (let page = 0; page < 80; page += 1) {
    expect(card.rows().length).toBeLessThanOrEqual(approvalCardRowBudget(rows));
    const [, last, all] = /\d+[-–](\d+)of(\d+)/u.exec(card.screen()) ?? [];
    expect(last).toBeDefined();
    if (last === all) return;
    card.view.stdin.write(" ");
    await vi.waitFor(() => expect(card.screen()).not.toMatch(new RegExp(`[-–]${last}of`, "u")));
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
  await card.press("\r");
  await vi.waitFor(() => expect(card.screen()).toContain(packed("you said no")));
});

it("no key is silent: a first yes and a yes too early inside `v` both say why nothing happened", async () => {
  const card = await open("many lines", 10, 80);
  await card.press("1");
  expect(card.screen()).toMatch(/Nothinghasrunyet·1[a-z]+,alsoto\d+linesyouhavenotseen/u);
  await card.press("q");
  expect(card.screen()).toMatch(/\+\d+lines,vshowsthem/u);
  card.view.stdin.write("v");
  await vi.waitFor(() => expect(card.screen()).toContain(packed("Nothing has run yet")));
  card.view.stdin.write("1");
  await vi.waitFor(() => expect(card.screen()).toContain(packed("too early, this had only just opened: press 1 again")));
  card.view.stdin.write("G");
  await vi.waitFor(() => expect(card.screen()).toMatch(/-(\d+)of\1,/u));
  await keyAlone();
  expect(card.onDecide).not.toHaveBeenCalled();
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
      await vi.waitFor(() => expect(card.screen()).toMatch(/yes|resume/u));
      expect(card.rows().length).toBeLessThanOrEqual(approvalCardRowBudget(rows));
      expect(card.screen()).toContain(packed(FIRST[name]));
      expect(card.screen()).toMatch(/[Ee]sc(?:no|deny)/u);
      expect(card.screen()).not.toContain(packed(APPROVAL_WINDOW_TOO_SMALL.slice(0, 27)));
      await card.press("1");
      if (card.onDecide.mock.calls.length === 0) {
        // Something that has to be read has no row here. The first yes opens all of it and says that nothing has run,
        // every page fits the window, and the second yes on the last page allows.
        expect(card.screen()).toContain(packed("Nothing has run yet · 1 "));
        await readToTheEnd(card, rows);
        expect(card.screen()).not.toMatch(/youhavenotseen|areleft/u);
        expect(card.onDecide).not.toHaveBeenCalled();
        await card.press("1");
      }
      expect(card.onDecide.mock.calls).toEqual([["once"]]);
    },
  );
});
