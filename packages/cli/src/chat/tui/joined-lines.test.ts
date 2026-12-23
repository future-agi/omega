import { describe, expect, it } from "vitest";
import { createJoinedLines, moveBreaks } from "./joined-lines.js";

/** A box that holds `text`, all of it from one unmarked read. */
function box(text: string) {
  const lines = createJoinedLines();
  lines.follow(text);
  lines.add(text.length, text.length);
  return lines;
}

describe("lines that arrived in one unmarked read", () => {
  it.each([
    ["/help\nmy message", "/help", "my message"],
    ["!echo hi\nrm -r old\nls\n", "!echo hi", "rm -r old\nls"],
    ["\n  /status\nüber 你好 🙂", "/status", "über 你好 🙂"],
  ])("%j: the command is sent with its own line only", (text, command, rest) => {
    expect(box(text).split(text)).toEqual({ command, rest });
    expect(box(text).split(text.trim())).toEqual({ command, rest }); // the start screen sends it trimmed
  });

  it.each(["a message\n/help", "/help", "/help\n"])("%j is sent whole", (text) => {
    expect(box(text).split(text)).toBeUndefined();
  });

  it("leaves the person's own line breaks alone", () => {
    const lines = createJoinedLines();
    lines.follow("!cat <<X\nbody\nX");
    expect(lines.split("!cat <<X\nbody\nX")).toBeUndefined();
    const more = "!cat <<X\nbody\nX\nmy message";
    lines.follow(more);
    lines.add(11, 11);
    expect(lines.split(more)).toEqual({ command: "!cat <<X\nbody\nX", rest: "my message" });
  });

  it("still knows the lines after both were edited", () => {
    const lines = box("!ehco hi\nmesage");
    for (const text of ["!echo hi\nmesage", "!echo hi\nmessage", "!echo hi there\nmessage"])
      lines.follow(text);
    expect(lines.split("!echo hi there\nmessage")).toEqual({
      command: "!echo hi there",
      rest: "message",
    });
  });

  it("still knows them after a look at the history, and forgets a line break that was deleted", () => {
    const lines = box("/help\nmessage");
    for (const text of ["", "an older message", "/help\nmessage"]) lines.follow(text);
    expect(lines.split("/help\nmessage")?.rest).toBe("message");
    lines.follow("/help message");
    expect(lines.split("/help message")).toBeUndefined();
  });

  it("moves the positions with the text", () => {
    expect(moveBreaks([2, 5], "ab\ncd\nef", "xab\ncd\nef")).toEqual([3, 6]);
    expect(moveBreaks([2, 5], "ab\ncd\nef", "ab\ncXd\nef")).toEqual([2, 6]);
    expect(moveBreaks([2, 5], "ab\ncd\nef", "abcd\nef")).toEqual([4]);
  });
});
