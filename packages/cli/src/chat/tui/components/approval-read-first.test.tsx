/**
 * The text of a card is read before a yes to it. The choices come with its last lines, in the place of the line that showed
 * more, so what a hand does on the way there is no answer to them. And what a yes covers is read before it is given: the
 * digits of the wider ones only move the mark.
 */
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore, ownPromptTime } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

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

const ESC = String.fromCharCode(27);
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const ENTER = "\r";
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Longer than an Enter in an opened text waits to be alone, and than a digit does. */
const ENTER_ALONE = 600;
const DIGIT_ALONE = 900;
/** A calm beat of a hand that goes on and on. */
const BEAT = 1_250;

/** One line more than the closed card has room for in a window of eighteen rows: two pages of the opened text there, one in a window of thirty. */
const LINES = Array.from({ length: 14 }, (_, line) => `step ${line + 1}`);
const LOW = 18;
const HIGH = 30;
const COMMAND: TuiApprovalRequest = {
  id: "command",
  command: LINES.map((line) => `echo ${line}`).join("\n"),
  risk: "moderate",
  fromLocalGate: true,
  allowedDecisions: ["deny", "once"],
};
/** Its yes can be given before all of it was read, and says so then. */
const CHANGE: TuiApprovalRequest = {
  id: "change",
  command: "write steps.txt",
  risk: "moderate",
  kind: "file_edit",
  factor: "file_edit",
  detail: ["@@ new file · 14 lines @@", ...LINES.map((line) => `+${line}`)].join("\n"),
  yes: { brief: "all edits in shop" },
  workspaceContained: true,
  fromLocalGate: true,
  allowedDecisions: ["deny", "once"],
};

interface Kind {
  readonly request: TuiApprovalRequest;
  readonly mark: "Yes" | "No";
  readonly answer: TuiApprovalDecision;
  /** So long an Enter for the marked choice waits after the choices came. */
  readonly wait: number;
  /** Away from the line that shows more, and back to it. */
  readonly andBack: readonly [string, string];
}
const KINDS: Readonly<Record<string, Kind>> = {
  "a command, which opens on No": {
    request: COMMAND,
    mark: "No",
    answer: "deny",
    wait: 2_000,
    andBack: [DOWN, UP],
  },
  "a file that programs load by themselves, which opens on Yes": {
    request: { ...CHANGE, yes: { ...CHANGE.yes, loadedAlone: true } },
    mark: "Yes",
    answer: "once",
    wait: 3_000,
    andBack: [DOWN, UP],
  },
  "any other change, which opens on Yes": {
    request: CHANGE,
    mark: "Yes",
    answer: "once",
    wait: 3_000,
    andBack: [UP, DOWN], // here the line that shows more is the last one
  },
};

async function show(request: TuiApprovalRequest, height = LOW) {
  const onDecide = vi.fn();
  const element = (rows: number): ReactElement => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      onDecide={onDecide}
      columns={80}
      rows={rows}
      motion="off"
    />
  );
  const view = render(element(height));
  await pause(20);
  vi.advanceTimersByTime(2_000);
  return {
    frame: () => (view.lastFrame() ?? "").replace(ANSI, "").replace(/\s+/gu, " "),
    decided: () => onDecide.mock.calls.map(([decision]) => decision as TuiApprovalDecision),
    /** `after`: the time since the key before, or since what stands there came. */
    press: async (key: string, after = 0, then = 20): Promise<void> => {
      vi.advanceTimersByTime(after);
      view.stdin.write(key);
      await pause(then);
    },
    grow: () => view.rerender(element(HIGH)),
  };
}
type Shown = Awaited<ReturnType<typeof show>>;

/** The first page of the opened text, with the line marked that shows more. */
async function firstPage(request: TuiApprovalRequest): Promise<Shown> {
  const card = await show(request);
  await card.press("1", 0, DIGIT_ALONE);
  expect(card.decided()).toEqual([]);
  expect(card.frame()).toContain("❯ Show");
  expect(card.frame()).toContain("step 1 ");
  expect(card.frame()).not.toContain("step 14");
  return card;
}

/** The last lines stand there with all choices, and `mark` is the marked one. */
function expectChoices(card: Shown, mark: "Yes" | "No"): void {
  expect(card.frame()).toContain("step 14");
  expect(card.frame()).toContain(mark === "Yes" ? "❯ Yes No" : "Yes ❯ No");
  expect(card.frame()).not.toContain("Show");
}

describe.each(Object.entries(KINDS))("%s", (_name, { request, mark, answer, wait, andBack }) => {
  it.each([
    ["Space", async (card: Shown) => await card.press(" ")],
    ["G", async (card: Shown) => await card.press("G")],
    ["a window that grows", async (card: Shown) => card.grow()],
  ] as const)(
    "the last lines, brought by %s: an Enter right after them does nothing, and one after a quiet moment answers",
    async (_way, bring) => {
      const card = await firstPage(request);
      vi.advanceTimersByTime(2_000);
      await bring(card);
      await vi.waitFor(() => expectChoices(card, mark));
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

  it.each([
    ["from the card on", []],
    ["after the arrows were tried on the first page", andBack],
  ] as const)(
    "an Enter in every beat, %s, reads all of it and never answers",
    async (_when, arrows) => {
      const card = await firstPage(request);
      vi.advanceTimersByTime(1_000);
      for (const arrow of arrows) await card.press(arrow, 200);
      expect(card.frame()).toContain("❯ Show");
      for (let beat = 1; beat <= 6; beat += 1) {
        await card.press(ENTER, BEAT, ENTER_ALONE);
        expect(card.decided(), `beat ${beat}`).toEqual([]);
      }
      expectChoices(card, mark);
      await card.press(ENTER, wait + 100, ENTER_ALONE);
      expect(card.decided()).toEqual([answer]);
    },
  );

  it("an arrow behind the last lines shows that the choices were seen: Enter counts 1.2 s after them, a digit does not", async () => {
    const withEnter = await firstPage(request);
    await withEnter.press(" ", 2_000);
    expectChoices(withEnter, mark);
    await withEnter.press(UP, 1_000);
    expect(withEnter.frame()).toContain("❯ Yes No");
    await withEnter.press(ENTER, 200, ENTER_ALONE);
    expect(withEnter.decided()).toEqual(["once"]);
    cleanup();

    noAnswerBefore();
    const withDigit = await firstPage(request);
    await withDigit.press(" ", 2_000);
    expectChoices(withDigit, mark);
    await withDigit.press(UP, 1_000);
    await withDigit.press("1", 600, DIGIT_ALONE);
    expect(withDigit.decided()).toEqual([]);
    expect(withDigit.frame()).toContain("too early: press 1 again in a moment");
    await withDigit.press("1", 3_100, DIGIT_ALONE);
    expect(withDigit.decided()).toEqual(["once"]);
  });
});

it.each([
  ["Yes", CHANGE, "once"],
  ["No", { ...CHANGE, workspaceContained: false }, "deny"],
] as const)(
  "a window that grows brings the whole change on a closed card with %s marked: an Enter right after it does nothing",
  async (mark, request, answer) => {
    const card = await show(request);
    expect(card.frame()).toContain("Show the rest first, ");
    expect(card.frame()).not.toMatch(/(?:^|❯ | )Yes\b/u);
    card.grow();
    await vi.waitFor(() => expectChoices(card, mark));
    for (const after of [0, 600, 2_900]) {
      await card.press(ENTER, after, ENTER_ALONE);
      expect(card.decided(), `${after} ms later`).toEqual([]);
    }
    expect(card.frame()).toContain(
      "The choices had only just changed: press it again in a moment.",
    );
    await card.press(ENTER, 3_100, ENTER_ALONE);
    expect(card.decided()).toEqual([answer]);
  },
);

const WIDER = "Yes, for exactly this until I close Omega";
const SAVED = "Yes, also after I close Omega";
/** What the card says of the marked line when a digit has marked it. */
const enterChooses = (line: string): string => `Enter: y${line.slice(1)}`;
const RUN: TuiApprovalRequest = {
  id: "run",
  command: "npm run deploy",
  risk: "moderate",
  fromLocalGate: true,
  allowedDecisions: ["deny", "once", "session", "always"],
};
const LONG: TuiApprovalRequest = {
  ...COMMAND,
  id: "long",
  allowedDecisions: ["deny", "once", "session"],
};

/** All lines were on the screen, and the choices below the last ones have just come. */
async function lastPage(): Promise<Shown> {
  const card = await firstPage(LONG);
  await card.press(" ", 2_000);
  expectChoices(card, "No");
  return card;
}

it("Down and Enter are No on every page, so right behind the last lines they are no yes for more", async () => {
  const card = await lastPage();
  await card.press(DOWN, 1_100);
  expect(card.frame()).toContain(`❯ ${WIDER}`);
  await card.press(ENTER, 500, ENTER_ALONE);
  expect(card.decided()).toEqual([]);
  expect(card.frame()).toContain("too early: press Enter again in a moment");
  await card.press(ENTER, 3_100, ENTER_ALONE);
  expect(card.decided()).toEqual(["session"]);
});

/** Real time in which a digit still waits to be alone. */
const DIGIT_WAITS = 100;

// The second line is "No", so who counts the lines means that with a 2.
describe.each([
  ["on the card", async (): Promise<Shown> => await show(RUN)],
  [
    "below an opened text",
    async (): Promise<Shown> => {
      const card = await lastPage();
      vi.advanceTimersByTime(3_100);
      return card;
    },
  ],
] as const)("the digit of a wider yes, %s, only moves the mark", (_where, open) => {
  it("2 alone answers nothing, also after five seconds, and the card says what Enter does", async () => {
    const card = await open();
    expect(card.frame()).toContain(`Yes ❯ No ${WIDER}`);
    await card.press("2", 0, DIGIT_ALONE);
    vi.advanceTimersByTime(5_000);
    await pause(50);
    expect(card.decided()).toEqual([]);
    expect(card.frame()).toContain(`Yes No ❯ ${WIDER}`);
    expect(card.frame()).toContain(enterChooses(WIDER));
  });

  it.each([
    [300, DIGIT_WAITS],
    [800, DIGIT_ALONE],
  ])("an Enter %i ms after the 2 answers nothing, and the card says so", async (after, alone) => {
    const card = await open();
    await card.press("2", 0, alone);
    await card.press(ENTER, after, ENTER_ALONE);
    expect(card.decided()).toEqual([]);
    expect(card.frame()).toContain(`❯ ${WIDER}`);
    expect(card.frame()).toContain(
      `${alone === DIGIT_ALONE ? "Not chosen yet. " : ""}${enterChooses(WIDER)}`,
    );
  });

  it("2 and Enter in one piece answer nothing", async () => {
    const card = await open();
    await card.press(`2${ENTER}`, 0, DIGIT_ALONE);
    expect(card.decided()).toEqual([]);
    expect(card.frame()).toContain(`❯ ${WIDER}`);
    expect(card.frame()).toContain(enterChooses(WIDER));
  });

  it("an Enter chooses the wider yes once the mark has stood there for a moment", async () => {
    const card = await open();
    await card.press("2", 0, DIGIT_ALONE);
    await card.press(ENTER, 1_500, ENTER_ALONE);
    expect(card.decided()).toEqual(["session"]);
  });

  it("2, then Up, then Enter at once is the no above it", async () => {
    const card = await open();
    await card.press("2", 0, DIGIT_ALONE);
    await card.press(UP, 200);
    expect(card.frame()).toContain(`Yes ❯ No ${WIDER}`);
    await card.press(ENTER, 200, ENTER_ALONE);
    expect(card.decided()).toEqual(["deny"]);
  });

  it("1 and Enter behind it are the plain yes", async () => {
    const card = await open();
    await card.press("1", 0, DIGIT_WAITS);
    await card.press(ENTER, 300, ENTER_ALONE);
    expect(card.decided()).toEqual(["once"]);
  });
});

it("an arrow goes on from the line that a digit has just marked", async () => {
  const card = await show(RUN);
  await card.press("2", 0, DIGIT_WAITS);
  expect(card.frame()).toContain(`❯ ${WIDER}`);
  await card.press(UP, 200);
  expect(card.frame()).toContain(`Yes ❯ No ${WIDER}`);
  await card.press(ENTER, 200, ENTER_ALONE);
  expect(card.decided()).toEqual(["deny"]);
});

it("an arrow ends the wait: the wider yes that it marked is chosen at once", async () => {
  const card = await show(RUN);
  await card.press("2", 0, DIGIT_ALONE);
  await card.press(DOWN, 200);
  expect(card.frame()).toContain(`❯ ${SAVED}`);
  await card.press(UP, 200);
  await card.press(ENTER, 200, ENTER_ALONE);
  expect(card.decided()).toEqual(["session"]);
});

it("3 marks the yes that is saved, and that one still needs its second Enter", async () => {
  const card = await show(RUN);
  await card.press("3", 0, DIGIT_ALONE);
  expect(card.frame()).toContain(`❯ ${SAVED}`);
  expect(card.frame()).toContain(enterChooses(SAVED));
  await card.press(ENTER, 800, ENTER_ALONE);
  expect(card.decided()).toEqual([]);
  expect(card.frame()).toContain(`Not chosen yet. ${enterChooses(SAVED)}`);
  await card.press(ENTER, 1_500, ENTER_ALONE);
  expect(card.decided()).toEqual([]);
  expect(card.frame()).toContain("nothing is saved yet");
  await card.press(ENTER, 1_100, ENTER_ALONE);
  expect(card.decided()).toEqual(["always"]);
});

it("3 and Enter in one piece save nothing", async () => {
  const card = await show(RUN);
  await card.press(`3${ENTER}`, 0, DIGIT_ALONE);
  expect(card.decided()).toEqual([]);
  expect(card.frame()).toContain(enterChooses(SAVED));
});

it("1 and Enter in one piece, right after the last lines, are as early as any other key", async () => {
  const card = await lastPage();
  await card.press(`1${ENTER}`, 600, DIGIT_ALONE);
  expect(card.decided()).toEqual([]);
});

it("on the older card of a very low window, where the digits stand on the choices, 2 answers", async () => {
  const card = await show({ ...RUN, allowedDecisions: ["deny", "once", "session"] }, 6);
  await vi.waitFor(() => expect(card.frame()).toContain("2 session"));
  expect(card.frame()).not.toContain("❯");
  await card.press("2", 0, DIGIT_ALONE);
  expect(card.decided()).toEqual(["session"]);
});
