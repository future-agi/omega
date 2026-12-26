import { describe, expect, it } from "vitest";
import { callWord } from "./call-word.js";

describe("the word of a call", () => {
  it("is the same for the same tool with the same arguments, in whatever order and form they come", () => {
    const args = { command: "ls", options: { deep: true, also: [1, { b: 1, a: 2 }] } };
    const other = {
      options: { also: [1, { a: 2, b: 1 }], deep: true },
      command: "ls",
      cwd: undefined,
    };
    expect(callWord("shell", other)).toBe(callWord("shell", args));
    expect(callWord("shell", JSON.stringify(other))).toBe(callWord("shell", args));
  });

  it.each([
    [
      ["shell", { command: "ls" }],
      ["exec", { command: "ls" }],
    ],
    [
      ["shell", { command: "ls" }],
      ["shell", { command: "ls " }],
    ],
    [
      ["shell", { command: "ls" }],
      ["shell", { command: "ls", cwd: "src" }],
    ],
    [
      ["x", { a: ["b c"] }],
      ["x", { a: ["b", "c"] }],
    ],
    [
      ["x", { a: { 0: "b" } }],
      ["x", { a: ["b"] }],
    ],
    [
      ["x", { a: 1 }],
      ["x", { a: "1" }],
    ],
    [
      ["x", { a: null }],
      ["x", {}],
    ],
    [
      ["x", {}],
      ["x", []],
    ],
    [
      ["x", {}],
      ["x", undefined],
    ],
  ] as const)("tells %j from %j", (one, two) => {
    expect(callWord(one[0], one[1])).not.toBe(callWord(two[0], two[1]));
  });

  it("knows a command again when it only gets more time or another description", () => {
    const once = { command: "npm run migrate", cwd: "packages/shop", stdin: "yes" };
    for (const beside of [{ timeoutMs: 600_000 }, { description: "again" }, { wallClockMs: 9 }])
      expect(callWord("shell", { ...once, ...beside })).toBe(callWord("shell", once));
    expect(callWord("shell", { ...once, cwd: "." })).not.toBe(callWord("shell", once));
    expect(callWord("shell", { ...once, stdin: "no" })).not.toBe(callWord("shell", once));
    expect(callWord("shell", { ...once, background: true })).not.toBe(callWord("shell", once));
    // Of any other tool nobody knows what a field means.
    const ticket = { id: "1", description: "one" };
    expect(callWord("ticket", { ...ticket, description: "two" })).not.toBe(
      callWord("ticket", ticket),
    );
  });

  it("holds nothing of the arguments", () => {
    const word = callWord("shell", { command: "deploy --token hunter2hunter2" });
    expect(word).toMatch(/^[\w-]{43}$/u);
  });
});
