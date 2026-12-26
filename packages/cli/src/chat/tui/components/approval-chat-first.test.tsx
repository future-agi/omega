/**
 * A command that only tests, checks or builds the project is asked about again and again, so its answer for the chat stands
 * first and the plain yes last. The mark and the keys stay where they are for every command.
 */
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REACHES_OUTSIDE } from "../../approval-runs-lines.js";
import { UNTIL_CLOSED } from "../../kept-families.js";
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

const TESTS: CardYes = {
  place: "shop",
  again: `don't ask again for "npm test" in this chat`,
  brief: '"npm test"',
  chatFirst: true,
  runs: { text: "vitest run", file: "package.json" },
  beware: [REACHES_OUTSIDE],
};

async function cardOf(
  yes: CardYes = TESTS,
  more: Partial<TuiApprovalRequest> = {},
  isReady = true,
  draft = "",
) {
  const answers: TuiApprovalDecision[] = [];
  const view = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={{
        id: "tests",
        command: "npm test",
        risk: "moderate",
        kind: "command",
        fromLocalGate: true,
        allowedDecisions: ["once", "session", "deny"],
        yes,
        ...more,
      }}
      columns={80}
      rows={24}
      draft={() => draft}
      onStrayInput={() => undefined}
      onDecide={(decision) => {
        answers.push(decision);
      }}
    />,
  );
  if (isReady) await promptTakesEnter();
  const rows = (): readonly string[] =>
    (view.lastFrame() ?? "").split("\n").map((row) => row.trimEnd());
  const press = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await wait(120);
    }
  };
  return { answers, rows, text: () => rows().join("\n"), press };
}

describe("a command that only tests, checks or builds", () => {
  it("has its answer for the chat first, the plain yes last, and the mark on No", async () => {
    const card = await cardOf();
    expect(card.text()).toContain("  Yes, npm test in this chat\n❯ No\n  Only this time\n");
    expect(card.text()).toContain("It runs your project's own script, in package.json: vitest run");
  });

  it.each([
    [[UP, ENTER], "session"],
    [[DOWN, ENTER], "once"],
    [[ENTER], "deny"],
  ] as const)("answers with the marked line (%#)", async (keys, answer) => {
    const card = await cardOf();
    for (const key of keys) {
      await card.press(key);
      await wait(1_300);
    }
    await wait(1_300);
    expect(card.answers).toEqual([answer]);
  });

  it.each([
    ["1", "Yes, npm test in this chat", "session"],
    ["2", "Yes, npm test in this chat", "session"],
    ["3", "Only this time", "once"],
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

  it.each(["o", "once", "Once!", "yes, once", "only this time"])(
    "%s and Enter allow only this run",
    async (words) => {
      const card = await cardOf();
      await card.press(...words);
      await wait(300);
      expect(card.text()).toContain("Enter: only this time");
      expect(card.answers).toEqual([]);
      await wait(900);
      await card.press(ENTER);
      await wait(300);
      expect(card.answers).toEqual(["once"]);
    },
  );

  it("y and Enter allow only this run, and the card says so before", async () => {
    const card = await cardOf();
    await card.press("y");
    await keyAlone();
    expect(card.text()).toContain("Enter: yes, this one time");
    expect(card.answers).toEqual([]);
    await wait(1_100);
    await card.press(ENTER);
    await wait(300);
    expect(card.answers).toEqual(["once"]);
  });

  it.each([
    ["1", ENTER],
    ["1\r", ""],
    ["y", ENTER],
  ])("a key and an Enter for the card before give nothing here (%#)", async (key, enter) => {
    const card = await cardOf(TESTS, {}, false);
    await card.press(key);
    if (enter !== "") await card.press(enter);
    await wait(1_500);
    expect(card.answers).toEqual([]);
  });

  it("while a message waits in the box, y and two Enters allow only this run", async () => {
    const card = await cardOf(TESTS, {}, true, "a message that I began");
    await card.press("y");
    await keyAlone();
    await wait(1_100);
    await card.press(ENTER);
    await wait(700);
    expect(card.answers).toEqual([]);
    await card.press(ENTER);
    await wait(700);
    expect(card.answers).toEqual(["once"]);
  });

  it("two commands, and an answer that ends with Omega", async () => {
    const both = { ...TESTS, brief: '"npm run lint" and "npm test"' };
    expect((await cardOf(both)).text()).toContain(
      "  Yes, npm run lint and npm test in this chat\n❯ No\n",
    );
    cleanup();
    const until = { ...TESTS, again: `don't ask again for "npm test" ${UNTIL_CLOSED}` };
    expect((await cardOf(until)).text()).toContain("  Yes, npm test until I close Omega\n❯ No\n");
  });

  it("the rule can name the narrow yes too", async () => {
    const pages = {
      ...TESTS,
      title: "open a web page",
      again: "x",
      brief: "every page for this team",
      once: "only this page",
    };
    expect((await cardOf(pages)).text()).toContain(
      "  Yes, every page for this team in this chat\n❯ No\n  Only this page\n",
    );
  });

  it("says on the card what else the first answer allows", async () => {
    const card = await cardOf({
      ...TESTS,
      beware: [
        REACHES_OUTSIDE,
        "Omega may already change files here. With the yes for this chat it can also change the tests and run them without asking.",
      ],
    });
    expect(card.text().replace(/\s+/gu, " ")).toContain(
      "With the yes for this chat it can also change the tests and run them without asking.",
    );
    expect(card.text()).not.toContain("Show the whole text");
  });

  it("has no yes before a hidden sign was read, and the usual order where the rule says nothing", async () => {
    const hidden = await cardOf(TESTS, { command: "npm test\u200b" });
    expect(hidden.text()).not.toMatch(/Yes, npm test|Only this time/u);
    cleanup();
    const { chatFirst: _first, ...usual } = TESTS;
    expect((await cardOf(usual)).text()).toContain(
      '  Yes\n❯ No\n  Yes, always for "npm test" in this chat\n',
    );
    cleanup();
    // Without an answer for the chat on the card the plain yes keeps its name and its place.
    const alone = await cardOf(TESTS, { allowedDecisions: ["once", "deny"] });
    expect(alone.text()).toMatch(/^ {2}Yes\n❯ No\n/mu);
  });
});

describe("the question about the web for a whole message", () => {
  const WEB: CardYes = {
    title: "search and read public pages for this",
    who: "Omega and its helpers",
    about: "address",
    because: "it made up this address, and neither you nor a search named made-up.example",
    once: "yes, this page",
    no: "no, nothing else for this message",
    again: `don't ask again for searches and public pages ${UNTIL_CLOSED}`,
    brief: "every public page",
    shows: "https://made-up.example/a",
  };
  const NAMED: CardYes = { ...WEB, once: "yes, for this question", onlyReads: true };
  const card = (yes: CardYes) =>
    cardOf(yes, { kind: "tool", command: "https://made-up.example/a", factor: "open_world_tool" });

  it("has the plain yes first, then the no, and the wider yes in a line behind them", async () => {
    expect((await card(WEB)).text()).toMatch(
      /^ *Yes, this page\n *❯ No, nothing else for this message\n *Yes, for every public page until I close Omega\n/mu,
    );
    cleanup();
    // A page that somebody named is only read: there the mark stands on the plain yes.
    expect((await card(NAMED)).text()).toMatch(
      /^ *❯ Yes, for this question\n *No, nothing else for this message\n *Yes, for every public page until I close Omega\n/mu,
    );
  });

  it("shows a long address whole, also in a small window", async () => {
    const words = Array.from({ length: 60 }, (_, at) => `word${at}`).join("-");
    const shows = `https://made-up.example/${words}`;
    const { text } = await cardOf(
      {
        title: "read a web page",
        about: "address",
        because: "it is long",
        shows,
        no: "no, no address like this for this message",
      },
      {
        kind: "tool",
        command: shows,
        factor: "open_world_tool",
        allowedDecisions: ["once", "deny"],
      },
    );
    expect(text().replace(/\s+/gu, "")).toContain(shows);
    expect(text()).toMatch(/^ *Yes\n *❯ No, no address like this for this message\n/mu);
  });

  it.each([
    [WEB, [ENTER], "deny"],
    [WEB, ["1"], "once"],
    [WEB, [UP, ENTER], "once"],
    [WEB, [DOWN, ENTER], "session"],
    [NAMED, [ENTER], "once"],
    [NAMED, ["1"], "once"],
    [NAMED, [DOWN, ENTER], "deny"],
  ] as const)("each key gives what its line says (%#)", async (yes, keys, answer) => {
    const { press, answers } = await card(yes);
    for (const key of keys) {
      await press(key);
      await wait(1_300);
    }
    await wait(1_300);
    expect(answers).toEqual([answer]);
  });
});

describe("a card under the person's own rule", () => {
  it("says the danger too", async () => {
    const { text } = await cardOf(
      { place: "shop", warns: "this deletes files", always: "your rule: “never change src”" },
      { command: "rm -rf src", allowedDecisions: ["once", "deny"] },
    );
    expect(text()).toMatch(/This deletes files\.\n *Your rule: “never change src”\.\n/u);
    expect(text()).toMatch(/^ *Yes\n *❯ No\n/mu);
  });
});
