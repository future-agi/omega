/**
 * What each line of a unified diff is. `@@ -a,b +c,d @@` says how many lines of the files follow, and those are lines of the
 * files whatever they say: `--- old` is a line `-- old` that goes, `+++ i;` a line `++ i;` that comes. Only outside of them
 * such a line is a header.
 */
import { regExpExec } from "../own-fields.js";

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

/** `end`: the note that a file has no line end. `outside`: a header, or text that is no diff; its beginning says which. */
export type DiffLinePart = "hunk" | "add" | "del" | "context" | "end" | "outside";

export function partsOfDiff(lines: readonly string[]): readonly DiffLinePart[] {
  let before = 0;
  let after = 0;
  return lines.map((line) => {
    const counts = regExpExec(HUNK, line);
    if (counts !== null) {
      [before, after] = [Number(counts[1] ?? 1), Number(counts[2] ?? 1)];
      return "hunk";
    }
    if (line.startsWith("\\")) return "end";
    if (before === 0 && after === 0) return "outside";
    if (line.startsWith("+") && after > 0) {
      after -= 1;
      return "add";
    }
    if (line.startsWith("-") && before > 0) {
      before -= 1;
      return "del";
    }
    if ((line.startsWith(" ") || line.trim() === "") && before > 0 && after > 0) {
      before -= 1;
      after -= 1;
      return "context";
    }
    [before, after] = [0, 0]; // it was cut off here
    return "outside";
  });
}
