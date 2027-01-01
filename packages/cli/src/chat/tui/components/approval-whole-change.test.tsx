/**
 * The text of a change is opened to be read. What fits the window stands there at once. When nothing more is left to show,
 * the mark stands where the card had put it at the beginning, and the choices still count only after a moment.
 */

import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore, ownPromptTime, promptCounts } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { cardRows } from "./card-rows.test-helper.js";
import { approvalCardRowBudget } from "./approval-card-layout.js";
import { layoutDetailRows } from "./approval-card-text.js";
import { cardWidth } from "./approval-question.js";

vi.setConfig({ testTimeout: 60_000 });
const { render, cleanup } = createTrackedInkRenderer();
beforeEach(() => {
  ownPromptTime();
  noAnswerBefore();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const ESC = String.fromCharCode(27);
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const ENTER = "\r";
const CTRL_O = "\u000f";
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than an Enter waits to be alone, and than a digit or a `v` does. */
const ENTER_ALONE = 600;
const DIGIT_ALONE = 900;
/** A calm beat of a hand that goes on and on. */
const BEAT = 1_250;

const numbered = (count: number, text: string): string[] =>
  Array.from({ length: count }, (_, at) => `${text}${at + 1}`);
/** New lines in some places of a file: the closed card has room for them, but not for all that stands around them. */
const edited = (places: number, fresh: number): string =>
  Array.from({ length: places }, (_, place) => [
    `@@ -${place * 40 + 1},6 +${place * 40 + 1},${6 + fresh} @@`,
    ...numbered(3, ` before ${place + 1}.`),
    ...numbered(fresh, `+added ${place + 1}.`),
    ...numbered(3, ` behind ${place + 1}.`),
  ])
    .flat()
    .join("\n");
const asked = (detail: string, more: Partial<TuiApprovalRequest> = {}): TuiApprovalRequest => ({
  id: "change",
  command: "edit src/a.ts",
  detail,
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
const ORDINARY = asked(edited(3, 2));
const NEW_FILE = asked(["@@ new file · 59 lines @@", ...numbered(59, "+added ")].join("\n"), {
  command: "write src/new.ts",
});
const OUTSIDE = asked(edited(3, 2), { workspaceContained: false });
const COMMAND: TuiApprovalRequest = {
  id: "command",
  command: numbered(40, "echo step ").join("\n"),
  risk: "moderate",
  fromLocalGate: true,
  allowedDecisions: ["deny", "once"],
};

async function show(request: TuiApprovalRequest, columns = 80, rows = 24) {
  const onDecide = vi.fn();
  const element = (wide: number, high: number): ReactElement => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      onDecide={onDecide}
      columns={wide}
      rows={high}
      motion="off"
    />
  );
  const view = render(element(columns, rows));
  await promptCounts();
  await pause(20);
  vi.advanceTimersByTime(4_000);
  let shownIn = columns;
  const plain = (frame: string | undefined): string[] => cardRows(frame, shownIn);
  const inOneLine = (frame: string | undefined): string =>
    plain(frame).join(" ").replace(/\s+/gu, " ");
  return {
    rows: () => plain(view.lastFrame()),
    height: () => (view.lastFrame() ?? "").split("\n").length,
    frame: () => inOneLine(view.lastFrame()),
    /** Everything that was drawn so far. */
    frames: () => view.frames.map(inOneLine),
    decided: () => onDecide.mock.calls.map(([decision]) => decision as TuiApprovalDecision),
    /** `after`: the time since the key before, or since what stands there came. */
    press: async (key: string, after = 0, then = 20): Promise<void> => {
      vi.advanceTimersByTime(after);
      view.stdin.write(key);
      await pause(then);
    },
    resize: async (wide: number, high: number): Promise<void> => {
      shownIn = wide;
      view.rerender(element(wide, high));
      await pause(20);
    },
  };
}
type Shown = Awaited<ReturnType<typeof show>>;

/** Goes down to the line that begins like this. */
async function markLine(card: Shown, line: string): Promise<void> {
  for (let down = 0; down < 5 && !card.frame().includes(`❯ ${line}`); down += 1)
    await card.press(DOWN, 200);
  expect(card.frame()).toContain(`❯ ${line}`);
}
const byItsLine = async (card: Shown): Promise<void> => {
  await markLine(card, "Show ");
  await card.press(ENTER, 200, ENTER_ALONE);
};
const byKey =
  (key: string) =>
  async (card: Shown): Promise<void> =>
    await card.press(key, 0, DIGIT_ALONE);

/** Enter on "Show more" until nothing more is left. */
async function readOn(card: Shown): Promise<void> {
  expect(card.frame()).toContain("Show more");
  for (let page = 0; card.frame().includes("Show more"); page += 1) {
    expect(page).toBeLessThan(30);
    await markLine(card, "Show more");
    await card.press(ENTER, 1_300, ENTER_ALONE);
    expect(card.decided()).toEqual([]);
  }
}

const WIDER = "Yes, and all edits in shop in this chat";
interface Kind {
  readonly request: TuiApprovalRequest;
  readonly mark: "❯ Yes No" | "Yes ❯ No";
  readonly answer: TuiApprovalDecision;
  /** So long an Enter for the marked choice waits after the last lines came. */
  readonly wait: number;
  /** The last words of its text. */
  readonly last: string;
}
const KINDS: Readonly<Record<string, Kind>> = {
  "an ordinary change, which opens on Yes": {
    request: ORDINARY,
    mark: "❯ Yes No",
    answer: "once",
    wait: 3_000,
    last: "behind 3.3",
  },
  "a long new file, which opens on Yes": {
    request: NEW_FILE,
    mark: "❯ Yes No",
    answer: "once",
    wait: 3_000,
    last: "added 59",
  },
  "a change of a file elsewhere, which opens on No": {
    request: OUTSIDE,
    mark: "Yes ❯ No",
    answer: "deny",
    wait: 2_000,
    last: "behind 3.3",
  },
};

describe.each(Object.entries(KINDS))("%s", (_name, { request, mark, answer, wait, last }) => {
  it.each([
    ["its own line", byItsLine],
    ["v", byKey("v")],
    ["ctrl-o", byKey(CTRL_O)],
  ] as const)(
    "opened by %s and read to its end: the mark stands where the card had put it",
    async (_way, open) => {
      const card = await show(request);
      expect(card.frame()).toContain(`${mark} `);
      await open(card);
      // On a busy machine the key can need longer than the time in which it waits to be alone.
      for (let wait = 0; wait < 50 && !card.frame().includes("Nothing has run yet"); wait += 1) await pause(100);
      expect(card.frame()).toContain("Nothing has run yet");
      expect(card.frame()).not.toContain(last);
      await readOn(card);
      expect(card.frame()).toContain(last);
      expect(card.frame()).toContain(`${mark} ${WIDER}`);
      // Its first line says nothing of the lines that stood on the closed card.
      const frames = card.frames();
      const opened = frames.slice(
        frames.findIndex((frame) => frame.includes("Nothing has run yet")),
      );
      expect(opened.length).toBeGreaterThan(2);
      expect(opened.length).toBeLessThan(frames.length);
      for (const frame of opened) {
        expect(frame).not.toContain("The first");
        expect(frame).toMatch(/^ *(?:✦ +)?Omega wants to (?:change src\/a\.ts|write src\/new\.ts) /u);
      }
    },
  );

  it.each([
    ["Enter", async (card: Shown) => await readOn(card)],
    [
      "Space",
      async (card: Shown) => {
        for (let page = 0; page < 30 && card.frame().includes("Show more"); page += 1)
          await card.press(" ", 600);
      },
    ],
    ["a window that grows", async (card: Shown) => await card.resize(80, 90)],
  ] as const)(
    "the last lines, brought by %s: an Enter right after them does nothing, and one after a quiet moment answers",
    async (_way, bring) => {
      const card = await show(request);
      await byItsLine(card);
      expect(card.frame()).toContain("❯ Show more");
      await bring(card);
      expect(card.frame()).toContain(last);
      expect(card.frame()).toContain(`${mark} ${WIDER}`);
      // Each one that comes too early begins the wait anew.
      for (const after of [0, 600, wait - 100]) {
        await card.press(ENTER, after, ENTER_ALONE);
        expect(card.decided(), `${after} ms later`).toEqual([]);
      }
      expect(card.frame()).toContain("too early: press Enter again in a moment");
      await card.press(ENTER, wait + 100, ENTER_ALONE);
      expect(card.decided()).toEqual([answer]);
    },
  );

  it("a window that grows over the closed card, with the line marked that shows more: an Enter right after it does nothing", async () => {
    const card = await show(request);
    await markLine(card, "Show ");
    await card.resize(80, 90);
    expect(card.frame()).toContain(last);
    expect(card.frame()).toContain(`${mark} ${WIDER}`);
    for (const after of [0, 600, 2_900]) {
      await card.press(ENTER, after, ENTER_ALONE);
      expect(card.decided(), `${after} ms later`).toEqual([]);
    }
    await card.press(ENTER, 3_100, ENTER_ALONE);
    expect(card.decided()).toEqual([answer]);
  });
});

it.each([ORDINARY, OUTSIDE])(
  "an Enter in every beat, from the card on, reads all of it and never answers",
  async (request) => {
    const isYes = request === ORDINARY;
    const card = await show(request);
    await byItsLine(card);
    for (let beat = 1; beat <= 7; beat += 1) {
      await card.press(ENTER, BEAT, ENTER_ALONE);
      expect(card.decided(), `beat ${beat}`).toEqual([]);
    }
    expect(card.frame()).toContain("behind 3.3");
    expect(card.frame()).toContain(`${isYes ? "❯ Yes No" : "Yes ❯ No"} ${WIDER}`);
    await card.press(ENTER, isYes ? 3_100 : 2_100, ENTER_ALONE);
    expect(card.decided()).toEqual([isYes ? "once" : "deny"]);
  },
);

it("a command that was read and is read once more ends on No", async () => {
  const card = await show(COMMAND);
  await card.press("1", 0, DIGIT_ALONE);
  for (let page = 0; page < 10 && !card.frame().includes("echo step 40"); page += 1)
    await card.press(" ", 1_300);
  expect(card.frame()).toContain("Yes ❯ No");
  await card.press("v", 1_300);
  expect(card.frame()).toContain("Yes ❯ No");
  vi.advanceTimersByTime(4_000);
  await byItsLine(card);
  await readOn(card);
  expect(card.frame()).toContain("echo step 40");
  expect(card.frame()).toContain("Yes ❯ No");
  for (const after of [0, 600, 1_900]) {
    await card.press(ENTER, after, ENTER_ALONE);
    expect(card.decided()).toEqual([]);
  }
  await card.press(ENTER, 2_100, ENTER_ALONE);
  expect(card.decided()).toEqual(["deny"]);
});

it("1 shows the text of a change that is read first, and at its end the mark stands on Yes", async () => {
  const card = await show(
    asked(NEW_FILE.detail!, { command: "write src/new.ts", yes: { brief: "all edits in shop" } }),
  );
  expect(card.frame()).toMatch(/❯ Show the rest first, \d+ more lines No /u);
  await card.press("1", 0, DIGIT_ALONE);
  await readOn(card);
  expect(card.frame()).toContain("added 59");
  expect(card.frame()).toContain("❯ Yes No Yes, ");
});

it("a mark that the person put on No stays there to the end", async () => {
  const card = await show(ORDINARY);
  await byItsLine(card);
  await card.press(UP, 200);
  await card.press(UP, 200);
  expect(card.frame()).toContain(`Yes ❯ No ${WIDER} Show more`);
  for (let page = 0; page < 30 && card.frame().includes("Show more"); page += 1)
    await card.press(" ", 600);
  expect(card.frame()).toContain("behind 3.3");
  expect(card.frame()).toContain(`Yes ❯ No ${WIDER}`);
  await card.press(ENTER, 2_100, ENTER_ALONE);
  expect(card.decided()).toEqual(["deny"]);
});

it("as long as the line stands there that shows more, the mark stays on it", async () => {
  let stood = 0;
  for (let fresh = 19; fresh <= 23; fresh += 1) {
    const card = await show(asked(edited(1, fresh)));
    await byItsLine(card);
    for (let page = 0; card.frame().includes("Show more"); page += 1) {
      expect(page).toBeLessThan(10);
      expect(card.frame(), `${fresh} new lines`).toContain("❯ Show more");
      // All of the change was there, and some of the text around it is left.
      if (!card.frame().includes("you have not seen")) stood += 1;
      await card.press(ENTER, 1_300, ENTER_ALONE);
      expect(card.decided()).toEqual([]);
    }
    expect(card.frame()).toContain(`❯ Yes No ${WIDER}`);
    cleanup();
    noAnswerBefore();
  }
  expect(stood).toBeGreaterThan(0);
});

describe("what fits the window stands there at once", () => {
  /** The rows of the text in the frame. */
  const textIn = (card: Shown): string[] =>
    card.rows().filter((row) => /^ *(?:\d+ +)?(?:src\/\S+ {2}\+\d+ −\d+$|[+]?added|before|behind)/u.test(row));

  it.each([
    [80, 24],
    [60, 20],
    [40, 24],
  ])("at %ix%i, and a change that is longer has pages", async (columns, rows) => {
    const budget = approvalCardRowBudget(rows);
    let atOnce = 0;
    let inPages = 0;
    for (let fresh = budget - 14; fresh <= budget - 9; fresh += 1) {
      const detail = edited(1, fresh);
      const all = layoutDetailRows(detail, cardWidth(columns), true).length;
      const card = await show(asked(detail), columns, rows);
      if (card.frame().includes("Show ")) {
        await byItsLine(card);
        if (card.frame().includes("Show more")) {
          await readOn(card);
          const around = card.rows().filter((row) => row.trim() !== "").length;
          expect(
            around - textIn(card).length + all,
            `${fresh} new lines, turned a page for nothing`,
          ).toBeGreaterThan(budget);
          inPages += 1;
        } else {
          expect(textIn(card)).toHaveLength(all);
          atOnce += 1;
        }
        expect(card.height()).toBeLessThanOrEqual(budget);
        expect(card.frame()).toMatch(/❯ Yes No Yes, /u);
      }
      expect(card.decided()).toEqual([]);
      cleanup();
      noAnswerBefore();
    }
    expect(atOnce).toBeGreaterThan(0);
    expect(inPages).toBeGreaterThan(0);
  });

  /** The closed card says "The first 12", and the opened text has room for all of it. */
  const SIXTEEN = asked(["@@ new file · 16 lines @@", ...numbered(16, "+added ")].join("\n"), {
    // So long that "New file, 16 lines" has no room behind it.
    command: "write src/of/the/shop/all-new-values.ts",
  });
  it.each([
    ["its own line", byItsLine],
    ["2", byKey("2")],
  ] as const)(
    "opened by %s: no yes counts sooner than after the last lines of a longer one",
    async (_way, open) => {
      for (const [key, alone, answer] of [
        [ENTER, ENTER_ALONE, "once"],
        ["1", DIGIT_ALONE, "once"],
        ["2", DIGIT_ALONE, "session"],
      ] as const) {
        const card = await show(SIXTEEN);
        expect(card.frame()).toContain("The first 12:");
        await open(card);
        expect(card.frame()).toContain("added 16");
        expect(card.frame()).not.toContain("Show ");
        expect(card.frame()).toContain(`❯ Yes No ${WIDER}`);
        if (key === "2") {
          // The digit only marks, and an Enter chooses.
          await card.press(key, 3_100, alone);
          expect(card.frame()).toContain(`Yes No ❯ ${WIDER}`);
          expect(card.decided()).toEqual([]);
          await card.press(ENTER, 1_100, ENTER_ALONE);
          expect(card.decided()).toEqual([answer]);
          cleanup();
          noAnswerBefore();
          continue;
        }
        for (const after of [0, 600, 2_900]) {
          await card.press(key, after, alone);
          expect(card.decided(), `${after} ms later`).toEqual([]);
        }
        await card.press(key, 3_100, alone);
        expect(card.decided()).toEqual([answer]);
        cleanup();
        noAnswerBefore();
      }
    },
  );

  it("the wider yes does not count sooner there either, also when the mark was moved to it", async () => {
    const card = await show(SIXTEEN);
    await card.press("2", 0, DIGIT_ALONE);
    await card.press(DOWN, 200);
    await card.press(DOWN, 200);
    expect(card.frame()).toContain(`Yes No ❯ ${WIDER}`);
    for (const after of [0, 600, 2_900]) {
      await card.press(ENTER, after, ENTER_ALONE);
      expect(card.decided(), `${after} ms later`).toEqual([]);
    }
    await card.press(ENTER, 3_100, ENTER_ALONE);
    expect(card.decided()).toEqual(["session"]);
  });

  it("what the card says to a key takes no line of the text away", async () => {
    let atOnce = 0;
    for (const [columns, rows] of [
      [80, 24],
      [60, 24],
      [50, 24],
    ] as const) {
      for (let fresh = 7; fresh <= 10; fresh += 1) {
        const at = `${fresh} new lines at ${columns}x${rows}`;
        const allowed = { allowedDecisions: ["deny", "once", "session", "always"] } as const;
        const card = await show(asked(edited(1, fresh), allowed), columns, rows);
        if (card.frame().includes("Show ")) await byItsLine(card);
        if (card.frame().includes("Nothing has run yet") && !card.frame().includes("Show more")) {
          atOnce += 1;
          const all = fresh + 7;
          expect(textIn(card), at).toHaveLength(all);
          await card.press(ENTER, 0, ENTER_ALONE);
          expect(card.frame()).toContain("too early: press Enter again in a moment");
          expect(textIn(card), at).toHaveLength(all);
          // The longest one asks for a second key, and what that key saves stands there whole.
          await card.press("3", 3_100, DIGIT_ALONE);
          expect(textIn(card), at).toHaveLength(all);
          await card.press(ENTER, 1_100, ENTER_ALONE);
          expect(card.frame()).toContain("is saved and holds next time too");
          expect(card.decided()).toEqual([]);
          expect(textIn(card), at).toHaveLength(all);
          expect(card.frame()).not.toContain("Show more");
          expect(card.height()).toBeLessThanOrEqual(approvalCardRowBudget(rows));
          // A 1 says what it does while it waits to be alone.
          await card.press("1", 3_100, 100);
          expect(card.decided()).toEqual([]);
          expect(textIn(card), at).toHaveLength(all);
          await pause(DIGIT_ALONE);
          expect(card.decided()).toEqual(["once"]);
        }
        cleanup();
        noAnswerBefore();
      }
    }
    expect(atOnce).toBeGreaterThan(2);
  });
});
