/**
 * The chat without the full screen asks about a command that only tests, checks or builds the project: its answer for the chat
 * stands first there too, and a plain yes gives it.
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
    expect(text).toContain(
      "Choice: [y] yes, npm test in this chat / [o] only this time / [d] deny (default: deny) >",
    );
    expect(text).toContain(
      `| yes    : yes, and don't ask again for "npm test" in this chat. Other commands and other folders still ask.`,
    );
    const both = {
      ...TESTS,
      brief: '"npm run lint" and "npm test"',
      again: "until you close Omega",
    };
    expect((await answered("n", both)).text).toContain(
      "[y] yes, npm run lint and npm test until I close Omega / [o]",
    );
  });

  it.each([
    ["y", true, true],
    ["yes", true, true],
    ["ok", true, true],
    ["1", true, true],
    ["s", true, true],
    ["2", true, true],
    ["o", true, false],
    ["Once", true, false],
    ["once.", true, false],
    ["ONCE!", true, false],
    ["only once", true, false],
    ["only this time", true, false],
    ["Yes, once", true, false],
    ["d", false, false],
    ["n", false, false],
    ["", false, false],
  ])("%j", async (answer, approved, forChat) => {
    expect(await answered(answer, TESTS)).toMatchObject({ approved, forChat });
  });

  it("does not take a y from before the question could be read, and says what to type", async () => {
    const early = await answered("y", TESTS, {}, 0);
    expect(early).toMatchObject({ approved: false, forChat: false });
    const wrong = await answered("x", TESTS);
    expect(wrong.text).toContain("Type y for yes in this chat, o for only this time, or d for no:");
  });

  it("leaves every other question as it is", async () => {
    const { chatFirst: _first, ...usual } = TESTS;
    expect(await answered("y", usual)).toMatchObject({ approved: true, forChat: false });
    expect(await answered("only this time", usual)).toMatchObject({ approved: false });
    expect((await answered("n", usual)).text).toContain(
      "Choice: [o] once / [s] session / [d] deny",
    );
    const once = await answered("y", TESTS, { grants: [] });
    expect(once).toMatchObject({ approved: true, forChat: false });
    expect(once.text).toContain("Choice: [o] once / [d] deny");
  });
});
