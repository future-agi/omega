/** Up in an empty message box offers the person's own words, not how the last chat was left. */
import { describe, expect, it } from "vitest";
import { upLines } from "./up-lines.js";

/** What Up shows, press after press. */
const presses = (history: readonly string[], older: number): readonly string[] =>
  [...upLines(history, older).lines].reverse();

describe("the lines that Up offers", () => {
  const LAST_CHAT = ["fix the login", "/model gpt", "now the tests", "/rename Login", "/exit"];

  it("a new chat begins with the last question of the earlier one, and no command of it comes at all", () => {
    expect(presses(LAST_CHAT, LAST_CHAT.length)).toEqual(["now the tests", "fix the login"]);
  });

  it("the words of this chat come first, then its commands, then the words of earlier chats", () => {
    const history = [...LAST_CHAT, "why does it fail", "/diff", "! npm test", "/status"];
    expect(presses(history, LAST_CHAT.length)).toEqual([
      "! npm test",
      "why does it fail",
      "/status",
      "/diff",
      "now the tests",
      "fix the login",
    ]);
  });

  it("a line keeps its place in the history, where its pasted text is kept", () => {
    const history = ["/exit", "old", "/status", "new"];
    const { lines, places } = upLines(history, 2);
    expect(lines).toEqual(["old", "/status", "new"]);
    expect(places.map((at) => history[at])).toEqual(lines);
  });

  it("the word exit is a command, and a path or a sentence about one is not", () => {
    const older = [
      "exit",
      "Quit",
      "/home/me/a.txt is empty",
      "what does /exit do",
      "/ is my root",
      "help me",
    ];
    expect(presses(older, older.length)).toEqual([
      "help me",
      "/ is my root",
      "what does /exit do",
      "/home/me/a.txt is empty",
    ]);
  });
});
