import { describe, expect, it } from "vitest";
import { columnText, jsonbText } from "./jsonb-text.js";

describe("JSON text for Postgres", () => {
  it("is JSON.stringify of a clean value, byte for byte", () => {
    for (const value of [
      null,
      1.5,
      "plain",
      { a: ["\u{1f600}", "caf\u00e9", "tab\t", "\u0001", "\ufffd"], b: { c: "line\n" } },
    ])
      expect(jsonbText(value)).toBe(JSON.stringify(value));
  });

  it("writes U+FFFD for a NUL and for half of an emoji, in values and in names, and leaves the rest", () => {
    const value = {
      "name\u0000": "a\u0000b",
      list: ["cut \ud83d", "\ude00 cut", "\ude00\ud83d", "\ud83d\ud83d\ude00 whole"],
    };
    expect(JSON.parse(jsonbText(value))).toEqual({
      "name\ufffd": "a\ufffdb",
      list: ["cut \ufffd", "\ufffd cut", "\ufffd\ufffd", "\ufffd\u{1f600} whole"],
    });
  });

  it("leaves a text that only spells such an escape", () => {
    for (const text of ["\\u0000", "\\\\u0000", "\\ud83d", "C:\\u0000\\ud83d"])
      expect(JSON.parse(jsonbText([text, "\u0000"]))).toEqual([text, "\ufffd"]);
  });

  it("takes a NUL out of a parameter for a text column, and nothing else", () => {
    expect(["a\u0000b\u0000", "plain", 7, null, true].map(columnText)).toEqual([
      "a\ufffdb\ufffd",
      "plain",
      7,
      null,
      true,
    ]);
  });
});
