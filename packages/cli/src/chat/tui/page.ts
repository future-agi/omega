/**
 * The page that the chat is written on: one left edge for what the person, Omega and the notices say, and lines that an eye can follow,
 * also in a window of 240 columns. Code, tables and what is copied as a whole may be as wide as the window.
 */
const PAGE_COLUMNS = 100;

/**
 * For Ink's `<Transform>` round a text that wraps: where a row was exactly full, Ink puts the space between the two words at the start of
 * the next row. It belongs to nobody there, and the left edge is straight without it.
 */
export const withoutLooseSpace = (row: string, index: number): string =>
  index === 0 ? row : row.replace(/^((?:\x1b\[[\d;:]*m)*) (?=[^ ])/u, "$1");

export const pageColumns = (columns: number): number =>
  Math.max(1, Math.min(PAGE_COLUMNS, columns));
