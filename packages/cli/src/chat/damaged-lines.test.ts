import { describe, expect, it } from "vitest";
import { damagedLineWords, lineNumbers } from "./damaged-lines.js";

describe("the words for damaged lines", () => {
  it("name up to five numbers, and count the rest", () => {
    expect(lineNumbers([7])).toBe("line 7");
    expect(lineNumbers([3, 7])).toBe("lines 3 and 7");
    expect(lineNumbers([1, 2, 3, 4, 5])).toBe("lines 1, 2, 3, 4 and 5");
    expect(lineNumbers([1, 2, 3, 4, 5, 6, 7])).toBe("lines 1, 2, 3, 4, 5 and 2 more");
  });

  it("tell a line that names what was erased from one that names nothing of it", () => {
    const words = (lines: number[], mayBeErased?: number[]): string[] =>
      damagedLineWords(
        { file: "/rows", lines, ...(mayBeErased === undefined ? {} : { mayBeErased }) },
        (file) => file.slice(1),
      );
    expect(words([2, 4, 6], [4])).toEqual([
      "line 4 of rows is damaged and still names what was erased: look at it, and delete it there",
      "lines 2 and 6 of rows are damaged, and nobody can tell whose they are: look at them, they can be deleted there",
    ]);
    expect(words([2, 4], [2, 4])).toEqual([
      "lines 2 and 4 of rows are damaged and still name what was erased: look at them, and delete them there",
    ]);
    expect(words([9])).toEqual([
      "line 9 of rows is damaged, and nobody can tell whose it is: look at it, it can be deleted there",
    ]);
    expect(words([])).toEqual([]);
  });
});
