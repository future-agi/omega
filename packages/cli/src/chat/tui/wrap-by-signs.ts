/**
 * What `wrap-ansi` makes of a line, with every sign measured once. That package measures each word and each row anew, and to tell whether a sign is an
 * emoji takes longer than everything else together: a long answer in emoji, Hindi or Arabic took a quarter of a second.
 *
 * Also preserves URL tokens (`https://...`, `www....`, conservatively excluding plain file paths like `src/main.rs`) on their own unbroken visual row so
 * terminal click-to-open works reliably, and splits oversized non-URL tokens strictly at grapheme-cluster boundaries so ZWJ emoji and combining diacritics
 * are never torn apart mid-cluster.
 */
import wrapAnsi from "wrap-ansi";

const SIGNS = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Colours and links of a line are carried from row to row, and controls have no cell: such a line is left to the package. */
const HAS_CONTROLS = /[\u0000-\u001F\u007F-\u009F]/u;
/** Conservative URL matcher (excludes local file paths such as `src/main.rs`). */
const URL_TOKEN_RE = /^[(\[<"']*?(?:https?:\/\/[^\s)\]>"]+|www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[^\s)\]>"]*)?)[.,;:!?)\]>"]*$/iu;
const known = new Map<string, number>();
const MOST_KNOWN = 5_000;

/** The cells of one sign as `wrap-ansi` counts them, by its own answer: with a blank and a letter behind it, it takes two more to stay in one row. */
function cellsOf(sign: string): number {
  let cells = known.get(sign);
  if (cells === undefined) {
    cells = 0;
    while (wrapAnsi(`${sign} b`, cells + 2, { trim: false }).includes("\n")) cells += 1;
    if (known.size >= MOST_KNOWN) known.clear();
    known.set(sign, cells);
  }
  return cells;
}

const cellsIn = (text: string): number => {
  let cells = 0;
  for (const { segment } of SIGNS.segment(text)) cells += cellsOf(segment);
  return cells;
};

/** Whether a whitespace-delimited token is a clickable URL that should not be split mid-token. */
export function isUrlToken(word: string): boolean {
  return URL_TOKEN_RE.test(word);
}

interface Word {
  text: string;
  cells: number;
}

/** The words between the blanks, or undefined where a blank and a sign beside it are one: then a row is not as wide as its words. */
function wordsOf(line: string): readonly Word[] | undefined {
  let word: Word = { text: "", cells: 0 };
  const words = [word];
  for (const { segment } of SIGNS.segment(line)) {
    if (segment === " ") words.push((word = { text: "", cells: 0 }));
    else {
      word.text += segment;
      word.cells += cellsOf(segment);
    }
  }
  return words;
}

/** The rows of `wrapAnsi(line, width, { trim: false, hard: true })`, preserving URLs and grapheme clusters. */
export function wrapLine(line: string, width: number): readonly string[] {
  const text = line.normalize();
  const words = HAS_CONTROLS.test(text) ? undefined : wordsOf(text);
  if (words === undefined) return wrapAnsi(line, width, { trim: false, hard: true }).split("\n");
  const rows = [""];
  let used = 0;
  const begin = (): void => {
    rows.push("");
    used = 0;
  };
  const add = (part: string, cells: number): void => {
    rows[rows.length - 1] += part;
    used += cells;
  };
  for (const [index, word] of words.entries()) {
    if (index > 0) {
      if (used >= width) begin();
      add(" ", 1);
    }
    if (word.cells <= width) {
      if (used + word.cells > width && used > 0 && word.cells > 0) begin();
      add(word.text, word.cells);
      continue;
    }
    // Keep clickable URLs unbroken on their own visual row so terminal click-to-open always works.
    if (isUrlToken(word.text)) {
      if (used > 0) {
        rows[rows.length - 1] = rows[rows.length - 1]!.replace(/ +$/u, "");
        begin();
      }
      add(word.text, word.cells);
      continue;
    }
    // A word that is longer than a row begins in this one, unless it then needs a row more.
    // Split strictly between grapheme clusters so ZWJ emoji and combining marks stay intact.
    const [here, below] = [
      1 + Math.floor((word.cells - (width - used) - 1) / width),
      Math.floor((word.cells - 1) / width),
    ];
    if (below < here) begin();
    const clusters = [...SIGNS.segment(word.text)].map((s) => s.segment);
    for (const [at, cluster] of clusters.entries()) {
      const cells = cellsOf(cluster);
      if (used > 0 && used + cells > width) begin();
      add(cluster, cells);
      if (used >= width && at < clusters.length - 1) begin();
    }
    // What has no cell stands at the end of the row before.
    if (used === 0 && rows.length > 1 && rows.at(-1) !== "") {
      const rest = rows.pop()!;
      rows[rows.length - 1] += rest;
    }
    used = cellsIn(rows.at(-1)!);
  }
  return rows;
}
