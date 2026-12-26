/**
 * Most of what a chat asks about is a change to a file of the project. In a trusted folder, where /undo takes it back, its card
 * begins with the yes for all edits of the chat, and that line is marked. A key that was meant for something else never gives it.
 */
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { yesToGit } from "../../git-work-card.js";
import type { CardYes } from "../../types.js";
import { keyAlone, noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

vi.setConfig({ testTimeout: 20_000 });
beforeEach(noAnswerBefore);
afterEach(cleanup);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";
/** Longer than the time in which nobody can have read the card. */
const READ = 1_400;

const EDITS: CardYes = {
  place: "shop",
  again: "all edits, new files and renames in shop, in this chat",
  brief: "all edits in shop",
  chatFirst: true,
  takesBack: true,
};
const SHORT = "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;";
const LONG = [
  "@@ new file · 59 lines @@",
  ...Array.from({ length: 59 }, (_, at) => `+const value${at + 1} = ${at + 1};`),
].join("\n");

async function cardOf(
  yes: CardYes = EDITS,
  more: Partial<TuiApprovalRequest> = {},
  isReady = true,
  draft = "",
  [columns, rowsThere]: readonly [number, number] = [80, 24],
) {
  const answers: TuiApprovalDecision[] = [];
  const view = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={{
        id: "edit",
        command: "edit src/a.ts",
        detail: SHORT,
        risk: "high",
        factor: "file_edit",
        kind: "file_edit",
        fromLocalGate: true,
        workspaceContained: true,
        allowedDecisions: ["once", "session", "deny"],
        yes,
        ...more,
      }}
      columns={columns}
      rows={rowsThere}
      draft={() => draft}
      onStrayInput={() => undefined}
      onDecide={(decision) => {
        answers.push(decision);
      }}
    />,
  );
  if (isReady) {
    await promptTakesEnter();
    await wait(READ);
  }
  const rows = (): readonly string[] =>
    (view.lastFrame() ?? "").split("\n").map((row) => row.trimEnd());
  const press = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await wait(120);
    }
  };
  return {
    answers,
    text: () => rows().join("\n"),
    press,
    write: (keys: string) => view.stdin.write(keys),
  };
}
const FIRST = "❯ Yes, and all edits in shop in this chat\n  Yes, only this one\n  No\n";

describe("a change to a file that /undo takes back, in a trusted folder", () => {
  it("begins with the yes for all edits, and that line is marked", async () => {
    expect((await cardOf()).text()).toContain(FIRST);
  });

  it.each([
    [[ENTER], "session"],
    [[DOWN, ENTER], "once"],
    [[DOWN, DOWN, ENTER], "deny"],
    [[DOWN, UP, ENTER], "session"],
  ] as const)("answers with the marked line (%#)", async (keys, answer) => {
    const card = await cardOf();
    for (const key of keys) {
      await card.press(key);
      await wait(300);
    }
    expect(card.answers).toEqual([answer]);
  });

  it.each([
    ["1", "Yes, and all edits in shop in this chat", "session"],
    ["2", "Yes, and all edits in shop in this chat", "session"],
    ["3", "Yes, only this one", "once"],
  ] as const)("%s only marks its line, and Enter gives it", async (key, line, answer) => {
    const card = await cardOf();
    await card.press(key);
    await wait(2_500);
    expect(card.answers).toEqual([]);
    expect(card.text()).toContain(`❯ ${line}`);
    await card.press(ENTER);
    await wait(300);
    expect(card.answers).toEqual([answer]);
  });

  it.each([
    ["only this one", "once"],
    ["once", "once"],
    ["yes", "once"],
    ["y", "once"],
    ["no", "deny"],
  ])("%s and Enter", async (words, answer) => {
    const card = await cardOf();
    await card.press(...words);
    await wait(1_200);
    expect(card.answers).toEqual([]);
    await card.press(ENTER);
    await wait(300);
    expect(card.answers).toEqual([answer]);
  });

  it("says before a typed yes that it is for this one", async () => {
    const card = await cardOf();
    await card.press("y");
    await keyAlone();
    expect(card.text()).toContain("Enter: yes, this one time");
  });

  it("names what the project's own scripts would run then", async () => {
    const card = await cardOf({
      ...EDITS,
      alsoOf: "what npm test runs",
      beware: [
        "Omega may already run npm test here. With 2 it can also change what it runs, without asking.",
      ],
    });
    const text = card.text().replace(/\s+/gu, " ");
    expect(text).toContain("Yes, and all edits in shop in this chat, also of what npm test runs");
    expect(text).toContain("With the yes for this chat it can also change what it runs");
    expect(text).not.toContain("With 2");
  });
});

describe("a key that was meant for something else gives no yes for the chat", () => {
  it.each([
    ["the Enter of the message, a moment late", [ENTER]],
    ["the same twice", [ENTER, ENTER]],
    ["a digit and an Enter", ["1", ENTER]],
    ["both in one", ["1\r"]],
    ["a yes for the card before", ["y", ENTER]],
  ])("%s", async (_name, keys) => {
    const card = await cardOf(EDITS, {}, false);
    await card.press(...keys);
    await wait(2_000);
    expect(card.answers).toEqual([]);
  });

  it("an Enter that comes while nobody can have read the card", async () => {
    const card = await cardOf(EDITS, {}, false);
    await promptTakesEnter();
    await card.press(ENTER);
    await wait(100);
    expect(card.answers).toEqual([]);
  });

  it("an Enter that is pressed again because nothing happened", async () => {
    const card = await cardOf(EDITS, {}, false);
    await promptTakesEnter();
    for (let press = 0; press < 5; press += 1) {
      await card.press(ENTER);
      await wait(700);
    }
    expect(card.answers).toEqual([]);
    expect(card.text()).toContain("Wait a moment, then press Enter once.");
    await wait(1_400);
    await card.press(ENTER);
    await wait(300);
    expect(card.answers).toEqual(["session"]);
  });

  it.each([[[200, 700, 600]], [[100, 300, 300, 300, 300, 300]], [[250, 1_100]]])(
    "quick Enters, the first ones before the card takes keys (%j)",
    async (pauses) => {
      const card = await cardOf(EDITS, {}, false);
      for (const pause of pauses) {
        await wait(pause);
        card.write(ENTER);
      }
      await wait(400);
      expect(card.answers).toEqual([]);
      await wait(1_600);
      await card.press(ENTER);
      await wait(300);
      expect(card.answers).toEqual(["session"]);
    },
  );

  it("an Enter that is held down from before the card", async () => {
    const card = await cardOf(EDITS, {}, false);
    for (let at = 0; at < 100; at += 1) {
      card.write(ENTER);
      await wait(33);
    }
    expect(card.answers).toEqual([]);
  });

  it.each(["\u001b[200~y\r\u001b[201~", "\u001b[200~1\n\u001b[201~"])(
    "a paste with a line end (%#)",
    async (paste) => {
      const card = await cardOf();
      card.write(paste);
      await wait(1_500);
      expect(card.answers).toEqual([]);
    },
  );

  it("an Enter while a message waits in the box", async () => {
    const card = await cardOf(EDITS, {}, true, "a message that I began");
    await card.press(ENTER);
    await wait(500);
    await card.press("y", ENTER);
    await wait(500);
    expect(card.answers).toEqual([]);
  });
});

describe("a change that is longer than the window", () => {
  const more = { command: "write src/new.ts", detail: LONG };

  it("has the plain yes first below its beginning, and marked", async () => {
    const card = await cardOf(EDITS, more);
    expect(card.text()).toMatch(/Omega wants to write src\/new\.ts, 59 lines\. The first \d+:/u);
    expect(card.text()).toContain(
      "❯ Yes, only this one\n  Yes, and all edits in shop in this chat\n  No\n  Show all 59 lines\n",
    );
  });

  it.each([
    [[ENTER], "once"],
    [["y", ENTER], "once"],
    [[DOWN, ENTER], "session"],
    [[DOWN, DOWN, ENTER], "deny"],
    [["1"], "once"],
    [["2", ENTER], "session"],
    [["only this one", ENTER], "once"],
  ] as const)("answers with the line that was chosen (%#)", async (keys, answer) => {
    const card = await cardOf(EDITS, more);
    for (const key of keys) {
      await card.press(key);
      await wait(1_300);
    }
    expect(card.answers).toEqual([answer]);
  });

  it("offers in the opened text no yes for the chat before its end was there", async () => {
    const card = await cardOf(EDITS, more);
    await card.press(DOWN, DOWN, DOWN, ENTER);
    await wait(300);
    expect(card.text()).toContain("lines you have not seen");
    expect(card.text()).not.toContain("all edits");
    expect(card.answers).toEqual([]);
  });

  it("is read first where somebody else's text may stand in the chat, and has the same order then", async () => {
    const { takesBack: _back, ...read } = EDITS;
    const card = await cardOf(read, more);
    expect(card.text()).toMatch(/❯ Show the rest first, \d+ more lines\n {2}No\n/u);
    for (let page = 0; page < 8 && !card.text().includes(FIRST); page += 1) {
      await card.press(ENTER);
      await wait(1_200);
    }
    expect(card.text()).toContain(FIRST);
    expect(card.answers).toEqual([]);
    await wait(3_200);
    await card.press(ENTER);
    await wait(800);
    expect(card.answers).toEqual(["session"]);
  });

  it("is read first where /undo does not take it back", async () => {
    const { takesBack: _back, chatFirst: _first, ...usual } = EDITS;
    const card = await cardOf(usual, more);
    expect(card.text()).toMatch(/❯ Show the rest first, \d+ more lines\n {2}No\n/u);
  });
});

describe("words that were learned on another card", () => {
  it("only this one is the plain yes where that stands first", async () => {
    const { chatFirst: _first, ...usual } = EDITS;
    const card = await cardOf(usual);
    expect(card.text()).toContain("❯ Yes\n  No\n  Yes, and all edits in shop in this chat\n");
    await card.press(..."only this one");
    await wait(1_200);
    expect(card.text()).toContain("Enter: only this time");
    await card.press(ENTER);
    await wait(300);
    expect(card.answers).toEqual(["once"]);
  });

  it.each([
    ["shop", "Yes, all edits in shop"],
    ["a-folder-with-a-name-of-forty-one-letters", "Yes, all edits in this folder"],
  ])("a small window still names what the marked line gives (%s)", async (folder, line) => {
    const card = await cardOf(
      { ...EDITS, brief: `all edits in ${folder}` },
      {},
      true,
      "",
      [40, 13],
    );
    expect(card.text()).toContain(`❯ ${line}\n  Yes, only this one\n  No\n`);
  });

  it("git commands that lose nothing have words of their own", async () => {
    const git: CardYes = {
      place: "shop",
      ...yesToGit("shop"),
      chatFirst: true,
    };
    const card = await cardOf(git, {
      command: "git add src",
      kind: "command",
      factor: "git_changes_repository",
      detail: "",
    });
    expect(card.text()).toContain(
      "  Yes, for git commands that lose nothing, until I close Omega\n❯ No\n  Only this time\n",
    );
  });
});

describe("the usual order", () => {
  it.each<[string, CardYes, Partial<TuiApprovalRequest>]>([
    ["the rule says nothing", { ...EDITS, chatFirst: undefined } as unknown as CardYes, {}],
  ])("where %s", async (_name, yes, more) => {
    const card = await cardOf(yes, more);
    expect(card.text()).not.toContain(FIRST);
    expect(card.text()).not.toContain("❯ Yes, and all edits");
  });

  it.each<[string, Partial<TuiApprovalRequest>]>([
    ["comes from elsewhere", { fromLocalGate: false }],
    ["lies outside the folder", { workspaceContained: false }],
    ["holds a sign that cannot be seen", { command: "edit src/a\u200b.ts" }],
  ])("the mark is not on a yes for a change that %s", async (_name, more) => {
    const card = await cardOf(EDITS, more);
    expect(card.text()).not.toMatch(/❯ Yes/u);
  });

  it("keeps the plain yes where the card has no answer for the chat", async () => {
    const card = await cardOf(EDITS, { allowedDecisions: ["once", "deny"] });
    expect(card.text()).toContain("❯ Yes\n  No\n");
  });
});
