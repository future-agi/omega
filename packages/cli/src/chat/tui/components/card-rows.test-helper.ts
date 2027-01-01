import { marginOf } from "../page.js";
import { SIGN_GAP } from "./changed-words.js";

const ANSI = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;:]*m`, "gu");
/** `12 +  text`: the number of a line, its sign and the columns behind it. */
const NUMBERED = new RegExp(`^(\\s*)\\d+ ([+ -]) {${SIGN_GAP}}`, "u");

/**
 * The rows of a question for a test of its words: from the column where the mark stands, without colours, and the lines of a change as the
 * change says them, without their numbers. The half rows above and below are empty rows here, and the star before the title is left out.
 * Where things stand, and what lies below them, is tested in question-look.test.tsx.
 */
export const cardRows = (frame: string | undefined, columns: number): string[] =>
  (frame ?? "")
    .replace(ANSI, "")
    .split("\n")
    .map((row) =>
      row
        .slice(Math.max(0, marginOf(columns) - 2))
        .replace(NUMBERED, "$1$2")
        .trimEnd(),
    )
    .map((row) => (/^\s*(?:▄+|▀+)$/u.test(row) ? "" : row.replace(/^(\s*)✦ /u, "$1  ")));

export const cardText = (frame: string | undefined, columns: number): string =>
  cardRows(frame, columns).join("\n");
