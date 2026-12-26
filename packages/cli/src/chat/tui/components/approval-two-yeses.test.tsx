/** Read before a yes: a card with more text than it has room for shows all of it first, and only then the choices. Nobody is refused, and nobody allows what never stood there. */
import type { ToolApprovalRequest } from "@omega/core";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "../../approval-gate.js";
import { asBuiltInCall } from "../../built-in-request.test-helper.js";
import { SessionToolApprovals } from "../../session-tool-approvals.js";
import type { ChatConfirmRequest } from "../../types.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

vi.setConfig({ testTimeout: 40_000 });
const { render, cleanup } = createTrackedInkRenderer();
beforeEach(noAnswerBefore);
afterEach(cleanup);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than a page of the text has to stand there, and than a digit waits to be alone. */
const READ_MS = 1_100;
const ALONE_MS = 800;
/** Longer than the choices have to stand there once all of the text was on the screen. */
const COUNTS_MS = 3_100;
const UP = "\u001b[A";
const ENTER = "\r";
const ESC = "\u001b";

const PEOPLE = Array.from(
  { length: 16 },
  (_, at) => `Person ${at + 1}\tperson${at + 1}@example.com\tcity ${at + 1}`,
);
const TABLE = PEOPLE.join("\n");

/** What the gate asks about a table that is typed into a page, after the chat has read pages and private data. */
async function typingCard(): Promise<TuiApprovalRequest> {
  let asked: ChatConfirmRequest | undefined;
  const answers = new SessionToolApprovals();
  answers.facts.noteResult("browser_snapshot", true, {
    url: "https://docs.example.com/people?key=1",
  });
  const approve = makeChatApproveTool(
    {
      workspace: process.cwd(),
      sessionToolApprovals: answers,
      confirm: async (request) => {
        asked = request;
        return false;
      },
    },
    true,
    {} as Parameters<typeof makeChatApproveTool>[2],
    true,
    () => [],
    undefined,
    undefined,
    () => "default",
    undefined,
    () => true,
  );
  await approve(
    asBuiltInCall({
      toolName: "browser_type",
      arguments: { ref: "e214", text: TABLE, clear: true, pressEnter: true },
      reason:
        "trifecta_egress: this turn read untrusted source web_search and sensitive source file_read; a shell or network action requires explicit approval.",
      annotations: {
        title: "Type in browser page",
        readOnly: false,
        destructive: true,
        openWorld: true,
      },
    } as unknown as ToolApprovalRequest),
  );
  if (asked === undefined) throw new Error("the gate did not ask");
  return cardOf(asked);
}
const cardOf = (asked: ChatConfirmRequest): TuiApprovalRequest => ({
  id: "ap-1",
  command: asked.command,
  origin: "foreground",
  risk: String(asked.risk),
  fromLocalGate: true,
  ...(asked.factor === undefined ? {} : { factor: asked.factor }),
  ...(asked.detail === undefined ? {} : { detail: asked.detail }),
  ...(asked.yes === undefined ? {} : { yes: asked.yes }),
  allowedDecisions: ["deny", "once", ...(asked.grants ?? [])],
});
const steps = (count: number): string =>
  Array.from({ length: count }, (_, at) => `echo step ${at + 1}`).join("\n");
/** Two pages in a window of 30 rows. The card marks "No" itself. */
const LONG: TuiApprovalRequest = {
  id: "long",
  command: steps(30),
  risk: "moderate",
  fromLocalGate: true,
  allowedDecisions: ["deny", "once"],
};
/** A change of a file in the folder: the card marks "Yes" itself. Without `yes` it is read to its end. */
const CHANGE: TuiApprovalRequest = {
  id: "change",
  command: "edit src/a.ts",
  risk: "moderate",
  factor: "file_edit",
  kind: "file_edit",
  workspaceContained: true,
  fromLocalGate: true,
  detail: ["@@ -0,0 +1,40 @@", ...Array.from({ length: 40 }, (_, at) => `+line ${at + 1}`)].join(
    "\n",
  ),
  allowedDecisions: ["deny", "once", "session"],
};
const ORDINARY: TuiApprovalRequest = {
  ...CHANGE,
  yes: { again: "allow edits in shop", brief: "all edits in shop" },
};

function show(request: TuiApprovalRequest, columns = 100, rows = 30) {
  const onDecide = vi.fn();
  const element = (next: TuiApprovalRequest, wide = columns, high = rows): ReactElement => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={next}
      onDecide={onDecide}
      columns={wide}
      rows={high}
      onStrayInput={() => {}}
    />
  );
  const view = render(element(request));
  const frame = () => view.lastFrame() ?? "";
  return {
    decided: () => onDecide.mock.calls.map(([decision]) => decision),
    frame,
    /** Everything that was drawn so far. */
    frames: () => view.frames,
    /** The frame as one line of words. */
    says: () => frame().replace(/\s+/gu, " "),
    press: async (key: string, then = 150) => {
      view.stdin.write(key);
      await wait(then);
    },
    change: (next: TuiApprovalRequest, wide?: number, high?: number) =>
      view.rerender(element(next, wide, high)),
  };
}
type Card = ReturnType<typeof show>;

/** "Show the next 20 lines, 9 are left": some of the text was never on the screen. */
const LEFT = /Show the next (?:\d+ lines|line), \d+ (?:is|are) left/u;
const FIRST = /Show the rest first, \d+ more lines?/u;
/** A choice that allows, with the mark or without it. */
const A_YES = /^(?:❯ | {2})Yes\b/mu;

/** The card with its text opened by the key 1. */
async function opened(request: TuiApprovalRequest): Promise<Card> {
  const card = show(request);
  await promptTakesEnter();
  expect(card.says()).toMatch(FIRST);
  expect(card.frame()).not.toMatch(A_YES);
  await card.press("1", ALONE_MS);
  expect(card.says()).not.toMatch(FIRST);
  expect(card.decided()).toEqual([]);
  return card;
}

/** Goes on with `key` until all of the text was on the screen. No yes stands there before that. */
async function readOn(card: Card, key = "1"): Promise<number> {
  let pages = 0;
  for (; pages < 10 && LEFT.test(card.says()); pages += 1) {
    expect(card.frame()).not.toMatch(A_YES);
    await wait(READ_MS);
    await card.press(key, ALONE_MS);
    expect(card.decided()).toEqual([]);
  }
  expect(card.says()).not.toMatch(LEFT);
  expect(card.frame()).toMatch(A_YES);
  return pages;
}

/** 2 only moves the mark to the yes that covers more, and an Enter chooses it once the mark has stood there. */
async function chooseWider(card: Card, says: string): Promise<void> {
  await card.press("2", ALONE_MS);
  expect(card.says()).toContain(says);
  await wait(READ_MS);
  expect(card.decided()).toEqual([]);
  await card.press(ENTER, ALONE_MS);
  expect(card.decided()).toEqual(["session"]);
}

describe("the card of the owner", () => {
  it.each([200, 120, 80])("is answered with one key at %i by 40, where all of it has room", async (columns) => {
    const card = show(await typingCard(), columns, 40);
    await promptTakesEnter();
    expect(card.frame()).toContain("person1@example.com");
    expect(card.frame()).toContain("person16@example.com");
    // It goes out after private data was read, so the card marks no yes itself.
    expect(card.frame()).toMatch(/^ +Yes *$/mu);
    expect(card.frame()).toMatch(/❯ No *$/mu);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual(["once"]);
  });

  it.each([
    [200, 20],
    [120, 20],
    [80, 20],
    [40, 40],
  ])(
    "is answered with two keys at %i by %i, and with one more for each page it needs",
    async (columns, rows) => {
      const card = show(await typingCard(), columns, rows);
      await promptTakesEnter();
      if (process.env["OMEGA_TEST_PICTURES"] === "1")
        console.log(`PICTURE ${columns}\n${card.frame()}\nEND`);
      expect(card.frame()).not.toMatch(A_YES);
      await card.press("1", ALONE_MS);
      if (process.env["OMEGA_TEST_PICTURES"] === "1")
        console.log(`PICTURE ${columns} opened\n${card.frame()}\nEND`);
      expect(card.decided()).toEqual([]);
      expect(card.frame()).toContain("person1@example.com");
      expect(card.says()).toContain(
        "Omega wants to type 16 email addresses, as a table, into docs.example.com and press Enter",
      );
      for (const ours of ["browser_type", "from ·", "foreground", "untrusted", "⚠", "╔"])
        expect(card.frame()).not.toContain(ours);
      await readOn(card);
      // It goes out after private data was read, so the card marks no yes itself.
      expect(card.frame()).toContain("person16@example.com");
      expect(card.frame()).toMatch(/^ +Yes, send it *$/mu);
      expect(card.frame()).toMatch(/❯ No *$/mu);
      await wait(COUNTS_MS);
      await card.press("1", ALONE_MS);
      expect(card.decided()).toEqual(["once"]);
    },
  );
});

describe("a card whose text was not on the screen", () => {
  const WIDE: TuiApprovalRequest = {
    ...LONG,
    allowedDecisions: ["deny", "once", "session", "always"],
  };

  it.each(["1", "2", "3"])("has no yes, and %s shows the text", async (key) => {
    const card = show(WIDE);
    await promptTakesEnter();
    expect(card.says()).toMatch(/Show the rest first, \d+ more lines ❯ No Or write/u);
    await card.press(key, ALONE_MS);
    expect(card.decided()).toEqual([]);
    expect(card.frame()).toMatch(/^ +echo step 1 *$/mu);
    expect(card.says()).toMatch(LEFT);
    expect(card.frame()).not.toMatch(A_YES);
  });

  it("has no yes from its first frame on, also when it comes in the place of a card that was read", async () => {
    const card = show(WIDE);
    await promptTakesEnter();
    expect(card.frames().filter((frame) => A_YES.test(frame))).toEqual([]);
    card.change({ ...WIDE, id: "short", command: "echo one" });
    await wait(300);
    expect(card.frame()).toMatch(A_YES);
    const before = card.frames().length;
    card.change({ ...WIDE, id: "other" });
    await wait(300);
    const later = card
      .frames()
      .slice(before)
      .filter((frame) => frame.includes("echo step 1"));
    expect(later.length).toBeGreaterThan(0);
    expect(later.filter((frame) => A_YES.test(frame))).toEqual([]);
  });

  it("offers every choice once all of it was there, and each one counts", async () => {
    const card = await opened(WIDE);
    await readOn(card);
    expect(card.says()).toContain(
      "Yes ❯ No Yes, for exactly this until I close Omega Yes, also after I close Omega",
    );
    await wait(COUNTS_MS);
    await chooseWider(card, "Enter: yes, for exactly this until I close Omega");
  });

  it("is read with the space bar as well", async () => {
    const card = await opened(LONG);
    for (let pages = 0; pages < 10 && LEFT.test(card.says()); pages += 1)
      await card.press(" ", 300);
    expect(card.frame()).toMatch(/^ +echo step 30 *$/mu);
    expect(card.frame()).toMatch(A_YES);
    await wait(COUNTS_MS);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual(["once"]);
  });

  it("turns no page for a key that comes before the page could be read, and does not keep it for later", async () => {
    const card = await opened(LONG);
    await card.press("1", 2_000);
    expect(card.says()).toContain("too early: press 1 again in a moment");
    expect(card.frame()).toMatch(/^ +echo step 1 *$/mu);
    await card.press("1", ALONE_MS);
    expect(card.frame()).not.toMatch(/^ +echo step 1 *$/mu);
    expect(card.decided()).toEqual([]);
  });

  it("shows itself again after Esc, which answers nothing, and still has no yes", async () => {
    const card = await opened(LONG);
    await card.press(ESC, 500);
    expect(card.says()).toMatch(FIRST);
    expect(card.frame()).not.toMatch(A_YES);
    await wait(READ_MS);
    await card.press("1", ALONE_MS);
    expect(card.says()).toMatch(LEFT);
    expect(card.decided()).toEqual([]);
  });
});

describe("the choices behind the last page", () => {
  it.each([
    ["another sign", async (card: Card) => await card.press("x")],
    ["another size of the window", async (card: Card) => void card.change(LONG, 90)],
    ["a stop of the program", async () => void process.emit("SIGCONT")],
  ])("take no key right behind %s", async (_what, between) => {
    const card = await opened(LONG);
    await readOn(card);
    await wait(COUNTS_MS);
    await between(card);
    await wait(200);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual([]);
  });

  it("are not those of another request that has come in its place: its own text is read first", async () => {
    const card = await opened(LONG);
    await readOn(card);
    await wait(COUNTS_MS);
    card.change({ ...LONG, id: "other", command: `${LONG.command}\nnpm publish` });
    await wait(500);
    expect(card.says()).toMatch(FIRST);
    await card.press("1", ALONE_MS);
    expect(card.says()).toMatch(LEFT);
    expect(card.decided()).toEqual([]);
  });

  it("take no part of a number and no held key", async () => {
    const card = await opened(LONG);
    await readOn(card);
    await wait(COUNTS_MS);
    await card.press("12", ALONE_MS);
    expect(card.decided()).toEqual([]);
    for (let at = 0; at < 20; at += 1) await card.press("1", 40);
    await wait(ALONE_MS);
    expect(card.decided()).toEqual([]);
  });

  // The hand that turned the pages goes on in its beat. Each key of it begins the wait anew.
  it.each([
    ["Enter on the marked No, for two seconds", LONG, ENTER, "Enter", "❯ No", "deny", 2_000],
    ["Enter on the marked Yes, for three", CHANGE, ENTER, "Enter", "❯ Yes", "once", 3_000],
    ["1, for three", LONG, "1", "1", "❯ No", "once", 3_000],
  ])("do not count at once: %s", async (_what, request, key, name, marked, decision, counts) => {
    const card = await opened(request);
    expect(await readOn(card, key)).toBeGreaterThan(0);
    expect(card.frame()).toContain(marked);
    for (const beat of [counts * 0.35, counts * 0.6]) {
      await wait(beat);
      await card.press(key, 300);
      expect(card.says()).toContain(`too early: press ${name} again in a moment`);
      expect(card.decided()).toEqual([]);
    }
    await wait(counts + 100);
    await card.press(key, ALONE_MS);
    expect(card.decided()).toEqual([decision]);
  });
});

it("a held Enter turns no page and gives no yes, also on a keyboard that repeats it only after more than a second", async () => {
  const card = show(CHANGE);
  const held = async (): Promise<void> => {
    for (let at = 0; at < 12; at += 1) await card.press(ENTER, 90);
    await wait(ALONE_MS);
  };
  await promptTakesEnter();
  expect(card.says()).toMatch(/❯ Show the rest first/u);
  await card.press(ENTER, 1_300);
  expect(card.says()).toMatch(LEFT);
  await held();
  expect(card.frame()).toMatch(/^ +\+line 1 *$/mu);
  await readOn(card, ENTER);
  await wait(COUNTS_MS);
  expect(card.frame()).toMatch(/❯ Yes *$/mu);
  await held();
  expect(card.decided()).toEqual([]);
  await card.press(ENTER, ALONE_MS);
  expect(card.decided()).toEqual(["once"]);
});

it("Up and Enter show the text of a card that marks No, and Enter alone is no", async () => {
  const read = show(LONG);
  await promptTakesEnter();
  await read.press(UP);
  expect(read.says()).toMatch(/❯ Show the rest first, \d+ more lines No /u);
  await read.press(ENTER, ALONE_MS);
  expect(read.says()).toMatch(LEFT);
  expect(read.decided()).toEqual([]);
  cleanup();
  noAnswerBefore();
  const no = show(LONG);
  await promptTakesEnter();
  await no.press(ENTER, ALONE_MS);
  expect(no.decided()).toEqual(["deny"]);
});

it("what nobody can take back is read to the end: each key shows the next page, and only the last one allows", async () => {
  const card = await opened({
    ...LONG,
    factor: "recursive_force_remove",
    command: `${steps(60)}\nrm -rf build`,
  });
  expect(card.frame()).not.toContain("rm -rf build");
  expect(await readOn(card)).toBeGreaterThan(1);
  expect(card.frame()).toContain("rm -rf build");
  await wait(COUNTS_MS);
  await card.press("1", ALONE_MS);
  expect(card.decided()).toEqual(["once"]);
});

describe("a change in the folder that /undo takes back", () => {
  it("says how much was not seen, and marks the line that shows more", async () => {
    const card = show(ORDINARY);
    await promptTakesEnter();
    expect(card.says()).toMatch(/❯ Show the rest first, \d+ more lines No /u);
    await card.press(ENTER, ALONE_MS);
    expect(card.decided()).toEqual([]);
    expect(card.says()).toMatch(/Yes, also to \d+ lines you have not seen No ❯ Show more /u);
    expect(card.says()).not.toContain("all edits in shop"); // for this one time only
    await wait(READ_MS);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual(["once"]);
  });

  it("shows more for 2, and gives the wider yes only when all of it was there", async () => {
    const card = show(ORDINARY);
    await promptTakesEnter();
    await card.press("2", ALONE_MS);
    for (let pages = 0; pages < 10 && card.says().includes("you have not seen"); pages += 1) {
      await wait(READ_MS);
      await card.press("2", ALONE_MS);
      expect(card.decided()).toEqual([]);
    }
    expect(card.says()).toContain("❯ Yes No Yes, and all edits in shop in this chat");
    await wait(COUNTS_MS);
    await chooseWider(card, "Enter: yes, and all edits in shop in this chat");
  });

  it("is read with Enter alone, and that beat does not go on into the yes", async () => {
    const card = show(ORDINARY);
    await promptTakesEnter();
    await card.press(ENTER, 700);
    for (let pages = 0; pages < 10 && card.says().includes("Show more"); pages += 1)
      await card.press(ENTER, 700);
    expect(card.frame()).toMatch(/❯ Yes *$/mu);
    expect(card.frame()).toMatch(/^ +\+line 40 *$/mu);
    await card.press(ENTER, 700);
    expect(card.decided()).toEqual([]);
    await wait(COUNTS_MS);
    await card.press(ENTER, ALONE_MS);
    expect(card.decided()).toEqual(["once"]);
  });

  it("is read to its end when programs load the file by themselves", async () => {
    const card = await opened({ ...ORDINARY, yes: { ...ORDINARY.yes, loadedAlone: true } });
    expect(card.says()).toMatch(LEFT);
    expect(card.frame()).not.toMatch(A_YES);
    expect(card.decided()).toEqual([]);
  });
});

it("a change that Omega cannot show to its end can be allowed one time, and the choice says what is missing", async () => {
  const lines = Array.from({ length: 30 }, (_, at) => `+line ${at + 1}`);
  const card = show({ ...CHANGE, detail: [...lines, "… +25 more diff lines"].join("\n") });
  await promptTakesEnter();
  expect(card.frame()).not.toMatch(A_YES);
  await card.press("1", ALONE_MS);
  await readOn(card);
  expect(card.says()).toContain("❯ Yes, also to 25 lines that Omega does not show No ");
  expect(card.says()).not.toContain("all edits");
  await wait(COUNTS_MS);
  await card.press("1", ALONE_MS);
  expect(card.decided()).toEqual(["once"]);
});

it("characters that cannot be seen are shown as codes, and always take two keys", async () => {
  const card = show({ ...LONG, id: "hidden", command: "echo a\u200bb" });
  await promptTakesEnter();
  expect(card.says()).toContain("Show the whole text first ❯ No ");
  await card.press("1", ALONE_MS);
  expect(card.decided()).toEqual([]);
  expect(card.frame()).toContain("\\u200b");
  expect(card.says()).toContain("Yes ❯ No ");
  await wait(COUNTS_MS);
  await card.press("1", ALONE_MS);
  expect(card.decided()).toEqual(["once"]);
});
