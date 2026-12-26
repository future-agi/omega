import { describe, expect, it } from "vitest";
import { readShellSegments } from "./worker-command-segments.js";

describe("a redirect is no word of its command", () => {
  it.each([
    ["ls 2>&- -la", ["ls -la"]],
    ["ls >-x -la", ["ls -la"]],
    ["ls 2>&1- -la", ["ls -la"]],
    ["ls {fd}<f -la", ["ls -la"]],
    ["<&- ls -la", ["ls -la"]],
  ])("%s", (line, commands) => {
    expect(readShellSegments(line).all).toEqual(commands);
  });

  it.each([
    ["ls {a[0]} <f", ["ls {a[0]}"]],
    ["ls {a-b}<f", ["ls {a-b}"]],
    ["ls - <f", ["ls -"]],
  ])("and a word that only looks like a part of one stays a word: %s", (line, commands) => {
    expect(readShellSegments(line).all).toEqual(commands);
  });

  it("an allow rule is asked for the same commands of a loop that reads from a process", () => {
    expect(readShellSegments("while read x; do ls; done < <(ls -a)").leaves).toEqual([
      "read x",
      "ls",
      "ls -a",
      "<(…)",
    ]);
  });
});
