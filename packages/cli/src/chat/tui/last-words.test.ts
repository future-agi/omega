import { describe, expect, it } from "vitest";
import {
  createTuiExitText,
  registerTuiExitEpilogue,
  registerTuiLastWords,
} from "./exit-epilogue.js";
import { lastWords } from "./last-words.js";
import type { TuiMessage } from "./types.js";

const messages: readonly TuiMessage[] = [
  { id: "u1", role: "user", text: "the first question" },
  { id: "a1", role: "assistant", text: "the first answer" },
  { id: "u2", role: "user", text: "the last question" },
  { id: "a2", role: "assistant", text: "Let me look." },
  { id: "s1", role: "system", text: "a note" },
  { id: "a3", role: "assistant", text: "It is **this**." },
];
const drawn = (id?: string): string => `\n\n  drawn ${id ?? "running"}   \n\n`;

describe("what the full-screen chat leaves in the shell", () => {
  it("is the last question and the last answer as it was drawn", () => {
    expect(lastWords(messages, "", drawn)).toBe("❯ the last question\n\n  drawn a3\n\n");
  });
  it("is what was written so far when somebody leaves in the middle, and nothing in an empty chat", () => {
    expect(lastWords(messages.slice(0, 3), "half", drawn)).toBe(
      "❯ the last question\n\n  drawn running\n\n",
    );
    expect(lastWords([], "", drawn)).toBe("");
  });
  it("is the answer's own text when it is not laid out, and the start of a long question", () => {
    const long: readonly TuiMessage[] = [
      { id: "u", role: "user", text: "a\nb\nc\nd\ne" },
      { id: "a", role: "assistant", text: "yes" },
    ];
    expect(lastWords(long, "", () => undefined)).toBe("❯ a\n  b\n  c …\n\nyes\n\n");
  });
  it("holds no order to the terminal, also none that is only there when another one is taken out", () => {
    const hidden = "say \u001b\u001b[0m]52;c;AAAA\u0007 it";
    const said = lastWords(
      [
        { id: "u", role: "user", text: hidden },
        { id: "a", role: "assistant", text: hidden },
      ],
      "",
      () => undefined,
    );
    expect(said).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F]/u);
  });
  it("stands above the closing line, once", () => {
    const controller = {};
    const written: string[] = [];
    registerTuiExitEpilogue(controller, () => "closing line\n");
    registerTuiLastWords(controller, () => "answer\n");
    const exit = createTuiExitText(controller, (text) => {
      written.push(text);
    });
    exit.read();
    exit.print();
    exit.flush();
    expect(written).toEqual(["answer\nclosing line\n"]);
  });
});
