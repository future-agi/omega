/**
 * The chat without the full screen asks about a command that only tests, checks or builds the project as about every other
 * one: a plain yes allows it once, and the answer for the chat has its own letter.
 */
import { describe, expect, it, vi } from "vitest";
import { requestChatConfirmation } from "./approval-gate.js";
import type { CardYes, ChatCommandIo, ChatConfirmRequest } from "./types.js";

const TESTS: CardYes = {
  place: "shop",
  again: `don't ask again for "npm test" in this chat`,
  brief: '"npm test"',
  chatFirst: true,
  note: "Other commands and other folders still ask.",
  runs: { text: "vitest run", file: "package.json" },
};

/** The answer comes after `after` ms: at 700 the question could be read. */
async function answered(
  answer: string,
  yes: CardYes,
  more: Partial<ChatConfirmRequest> = {},
  after = 700,
) {
  const grant = vi.fn();
  let text = "";
  const io: ChatCommandIo = {
    stdout: { write: (part: string | Uint8Array) => ((text += String(part)), true) },
    readControlLine: async () => {
      await new Promise((resolve) => setTimeout(resolve, after));
      return answer;
    },
  };
  const approved = await requestChatConfirmation(io, true, {
    command: "npm test",
    risk: "low",
    factor: "reduced_directory",
    tool: "shell",
    grants: ["session"],
    onApprovalScope: grant,
    yes,
    ...more,
  });
  return { approved, forChat: grant.mock.calls.length > 0, text };
}

describe("npm test in the chat without the full screen", () => {
  it("names both answers", async () => {
    const { text } = await answered("n", TESTS);
    expect(text).toContain("Choice: [o] once / [s] session / [d] deny");
    expect(text).toContain(
      `| session: yes, and don't ask again for "npm test" in this chat. Other commands and other folders still ask.`,
    );
  });

  it("says what the plain yes and the no cover in their own words, not in those of the yes for the chat", async () => {
    const { chatFirst: _first, ...usual } = TESTS;
    const web = {
      ...usual,
      brief: "every public page",
      again: "don't ask again for searches and public pages until you close Omega",
      once: "yes, this page",
      no: "no, nothing else for this message",
    };
    const { text } = await answered("n", web);
    expect(text).toContain("| once   : yes, this page.\n");
    expect(text).toContain("| no     : no, nothing else for this message.\n");
    expect(text).toContain("| choices: [o] once / [s] session / [d] deny\n");
  });

  it.each([
    ["y", true, false],
    ["yes", true, false],
    ["ok", true, false],
    ["1", true, false],
    ["session", true, true],
    ["s", true, true],
    ["2", true, true],
    ["o", true, false],
    ["Once", true, false],
    ["once.", true, false],
    ["ONCE!", true, false],
    ["d", false, false],
    ["n", false, false],
    ["", false, false],
  ])("%j", async (answer, approved, forChat) => {
    expect(await answered(answer, TESTS)).toMatchObject({ approved, forChat });
  });

  it("does not take a yes from before the question could be read, and says what to type", async () => {
    for (const answer of ["y", "s", "2"])
      expect(await answered(answer, TESTS, {}, 0)).toMatchObject({
        approved: false,
        forChat: false,
      });
    const wrong = await answered("x", TESTS);
    expect(wrong.text).toContain("Type o to allow it once, or d for no:");
  });

  it("leaves every other question as it is", async () => {
    const { chatFirst: _first, ...usual } = TESTS;
    expect(await answered("y", usual)).toMatchObject({ approved: true, forChat: false });
    expect((await answered("n", usual)).text).toContain(
      "Choice: [o] once / [s] session / [d] deny",
    );
    const once = await answered("y", TESTS, { grants: [] });
    expect(once).toMatchObject({ approved: true, forChat: false });
    expect(once.text).toContain("Choice: [o] once / [d] deny");
  });
});
