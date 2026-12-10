import { describe, expect, it } from "vitest";
import { studioChatGraphMessageOf } from "./chat.js";

describe("studioChatGraphMessageOf: what a run started outside Chat shows as a chat turn", () => {
  it("counts a text input and an object holding only a message", () => {
    expect(studioChatGraphMessageOf("Where is order 42?")).toBe("Where is order 42?");
    expect(studioChatGraphMessageOf({ message: "Where is order 42?" })).toBe("Where is order 42?");
    expect(studioChatGraphMessageOf("  padded  ")).toBe("  padded  ");
  });

  it("does not count empty text, other values, extra fields, or Chat's own turn shape", () => {
    for (const value of ["", "   ", 42, true, null, undefined, [], ["a"], {}, { message: "" }, { message: " " }, { message: 7 },
      { message: "hi", extra: 1 }, { text: "hi" }, { messages: [{ type: "human", content: "hi" }] },
      { message: "hi", history: [], chat: { turn: "t", after: null } }]) {
      expect(studioChatGraphMessageOf(value)).toBeUndefined();
    }
  });
});
