/**
 * Puts the replacement of an edit at the indentation of the file, when the edit was matched without looking at
 * indentation. The matched lines say how: line by line, the indentation the patch uses stands for the one the file has.
 *
 * That works only while both nest the lines alike. A line that is inside a block in the patch and beside it in the file
 * would come back in the wrong block, in some languages without any error. Then there is no answer, and the edit is
 * refused.
 */

/** The spaces and tabs a line starts with. */
export function leadingWhitespace(line: string): string {
  return /^[ \t]*/u.exec(line)?.[0] ?? "";
}

/** One depth of the matched lines: its indentation in the patch and in the file, as text and in columns. */
interface Level {
  readonly from: string;
  readonly to: string;
  readonly fromColumns: number;
  readonly toColumns: number;
}

const TAB_COLUMNS = 8;

/** The column the text of a line starts in. */
function columnsOf(indent: string): number {
  let columns = 0;
  for (const char of indent) columns += char === "\t" ? TAB_COLUMNS - (columns % TAB_COLUMNS) : 1;
  return columns;
}

/**
 * `newString` with the indentation of the file, for a match of `patternLines` at `fileLines[first]`; undefined when the
 * file nests the matched lines differently, or when a new line stands at a depth that cannot be placed.
 */
export function reindentToFile(
  newString: string,
  patternLines: readonly string[],
  fileLines: readonly string[],
  first: number,
): string | undefined {
  const pairs = patternLines.flatMap((line, index): Pair[] =>
    line.trim() === ""
      ? []
      : [{ from: leadingWhitespace(line), to: leadingWhitespace(fileLines[first + index] ?? "") }],
  );
  if (pairs.every(isSame)) return newString;
  const style = styleOf(
    newString,
    patternLines,
    fileLines.slice(first, first + patternLines.length),
  );
  if (style !== "patch") return style === "file" ? newString : undefined;

  const lines = newString.split("\n");
  const place = placer(
    pairs,
    lines.filter((line) => line.trim() !== "").map(leadingWhitespace),
    fileLines,
  );
  if (place === undefined) return undefined;
  const placed: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") {
      placed.push(line);
      continue;
    }
    const indent = leadingWhitespace(line);
    const target = place(indent);
    if (target === undefined) return undefined;
    placed.push(`${target}${line.slice(indent.length)}`);
  }
  return placed.join("\n");
}

/**
 * Whose indentation `newString` is written in. It is the patch's, unless its first line stands where the file has the
 * first matched line and the patch does not. Then the lines it keeps tell, and without one nothing does.
 */
function styleOf(
  newString: string,
  patternLines: readonly string[],
  fileLines: readonly string[],
): "patch" | "file" | undefined {
  const hasText = (line: string) => line.trim() !== "";
  const lines = newString.split("\n").filter(hasText);
  const start = (from: readonly string[]) => leadingWhitespace(from.find(hasText) ?? "");
  if (
    lines.length === 0 ||
    start(lines) === start(patternLines) ||
    start(lines) !== start(fileLines)
  )
    return "patch";
  const inPatch = new Set(patternLines.map((line) => line.trimEnd()));
  const inFile = new Set(fileLines.map((line) => line.trimEnd()));
  const kept = lines
    .map((line) => line.trimEnd())
    .filter((line) => inPatch.has(line) || inFile.has(line));
  return kept.some((line) => !inPatch.has(line)) && kept.every((line) => inFile.has(line))
    ? "file"
    : undefined;
}

/** The indentation of one matched line in the patch and in the file. */
interface Pair {
  readonly from: string;
  readonly to: string;
}

const isSame = ({ from, to }: Pair): boolean => from === to;

/** The depths of the matched lines, shallowest first, or undefined when patch and file do not nest them alike. */
function levelsOf(pairs: readonly Pair[]): Level[] | undefined {
  const known = new Map<string, string>();
  for (const { from, to } of pairs) {
    if ((known.get(from) ?? to) !== to) return undefined;
    known.set(from, to);
  }
  const levels = [...known]
    .map(([from, to]) => ({ from, to, fromColumns: columnsOf(from), toColumns: columnsOf(to) }))
    .sort((a, b) => a.fromColumns - b.fromColumns);
  const isDeeper = (level: Level, index: number) => {
    const above = levels[index - 1];
    return (
      above === undefined ||
      (level.fromColumns > above.fromColumns && level.toColumns > above.toColumns)
    );
  };
  return levels.every(isDeeper) ? levels : undefined;
}

/** Says for an indentation of the patch which one it is in the file; undefined when the two nest differently. */
function placer(
  pairs: readonly Pair[],
  newIndents: readonly string[],
  fileLines: readonly string[],
): ((indent: string) => string | undefined) | undefined {
  const [head, ...others] = pairs;
  // Copied from where its text starts, the first line lost its indentation and the others kept theirs.
  if (head?.from === "" && others.every(isSame) && others.some(({ from }) => from !== ""))
    return (indent) => (indent === "" ? head.to : indent);

  const levels = levelsOf(pairs);
  const top = levels?.[0];
  if (levels === undefined || top === undefined) return undefined;
  const known = new Map(levels.map(({ from, to }) => [from, to]));
  const shift = top.toColumns - top.fromColumns;
  const isPlainShift =
    levels.every((level) => level.toColumns - level.fromColumns === shift) &&
    [...newIndents, ...levels.flatMap(({ from, to }) => [from, to])].every(
      (indent) => !indent.includes("\t"),
    );
  const step = isPlainShift ? undefined : stepOf(levels, newIndents, fileLines);

  return (indent) => {
    const exact = known.get(indent);
    if (exact !== undefined) return exact;
    const columns = columnsOf(indent);
    if (isPlainShift) return columns + shift >= 0 ? " ".repeat(columns + shift) : undefined;
    if (step === undefined) return undefined;
    const shallower = levels.filter(({ fromColumns }) => fromColumns < columns).at(-1);
    if (shallower !== undefined) {
      const extra = columns - shallower.fromColumns;
      // What is left of a whole step lines text up, and is spaces in every style.
      return (
        shallower.to +
        step.to.repeat(Math.floor(extra / step.fromColumns)) +
        " ".repeat(extra % step.fromColumns)
      );
    }
    const steps = (top.fromColumns - columns) / step.fromColumns;
    if (!Number.isInteger(steps)) return undefined;
    const removed = step.to.repeat(steps);
    return top.to.endsWith(removed) ? top.to.slice(0, top.to.length - removed.length) : undefined;
  };
}

/** One step of depth: its columns in the patch, and its text in the file. */
function stepOf(
  levels: readonly Level[],
  newIndents: readonly string[],
  fileLines: readonly string[],
): { readonly fromColumns: number; readonly to: string } | undefined {
  const top = levels[0];
  if (top === undefined) return undefined;
  const distances = [...levels.map(({ fromColumns }) => fromColumns), ...newIndents.map(columnsOf)]
    .map((width) => Math.abs(width - top.fromColumns))
    .filter((distance) => distance > 0);
  const common = distances.reduce((a, b) => greatestCommonDivisor(a, b), 0);
  // One column is no step: a line is lined up with the text above it. The even distances are left.
  const fromColumns =
    common === 1
      ? distances
          .filter((distance) => distance % 2 === 0)
          .reduce((a, b) => greatestCommonDivisor(a, b), 0)
      : common;
  if (fromColumns === 0) return undefined;
  const next = levels[1];
  if (next === undefined) {
    const to = top.to.includes("\t") ? "\t" : stepOfFile(fileLines);
    return to === undefined ? undefined : { fromColumns, to };
  }
  const steps = (next.fromColumns - top.fromColumns) / fromColumns;
  const added = next.to.startsWith(top.to) ? next.to.slice(top.to.length) : "";
  const to = added.slice(0, added.length / steps);
  return to !== "" && to.repeat(steps) === added ? { fromColumns, to } : undefined;
}

/** The least indentation in the file: a tab, or two or more spaces. */
function stepOfFile(fileLines: readonly string[]): string | undefined {
  let least: string | undefined;
  for (const line of fileLines) {
    if (line.trim() === "") continue;
    const indent = leadingWhitespace(line);
    if (indent.startsWith("\t")) return "\t";
    if (indent.length > 1 && indent.length < (least?.length ?? Number.POSITIVE_INFINITY))
      least = indent;
  }
  return least;
}

function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? a : greatestCommonDivisor(b, a % b);
}
