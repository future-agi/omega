import { describe, expect, it } from "vitest";
import { behindCommand, chatNamed, resumeLine } from "./resume-line.js";

describe("the chat that /resume names", () => {
  it("comes back as it was, whatever its name is", () => {
    for (const id of [
      "chat-1",
      "one two",
      "one  two",
      " one ",
      "2026",
      "--json",
      "a --json",
      'say "hi"',
      '"',
      "été ☕ 2",
    ])
      for (const json of [false, true]) {
        const line = resumeLine(id, json);
        const { name, isQuoted } = chatNamed(behindCommand(line));
        expect(name).toBe(id);
        expect(isQuoted || !/^\d+$/u.test(name)).toBe(true);
        expect(line.endsWith(" --json")).toBe(json);
      }
    expect(resumeLine("chat-1")).toBe("/resume chat-1");
    expect(resumeLine("one two", true)).toBe('/resume "one two" --json');
  });

  it("reads what a person types", () => {
    expect(chatNamed(behindCommand("/resume one two"))).toEqual({
      name: "one two",
      isQuoted: false,
    });
    expect(chatNamed(behindCommand("  /continue --json 2 "))).toEqual({
      name: "2",
      isQuoted: false,
    });
    expect(behindCommand("/resume")).toBe("");
    expect(behindCommand("/resume --json")).toBe("");
  });
});
