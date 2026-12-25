/** Damaged lines of a file with one JSON object per line: what can still be read in one, and how an answer names them. */

/** Whether a field of a damaged line has one of `values`; undefined when no whole value of that field is there. */
export type Said = (field: string, values: ReadonlySet<unknown>) => boolean | undefined;

/** The texts of `field` that are whole in `line`. It may be two rows in one, so there can be more than one. */
function textsIn(line: string, field: string): unknown[] {
  const found = line.matchAll(new RegExp(`"${field}":("(?:[^"\\\\]|\\\\.){0,2000}")`, "gu"));
  return [...found].flatMap(([, text = ""]) => {
    try {
      return [JSON.parse(text) as unknown];
    } catch {
      return [];
    }
  });
}

export function saidIn(line: string): Said {
  return (field, values) => {
    const texts = textsIn(line, field);
    return texts.length === 0 ? undefined : texts.some((text) => values.has(text));
  };
}

/** So many numbers of lines are named one by one. */
const NAMED = 5;

/** "line 7", "lines 3 and 7", or "lines 1, 2, 3, 4, 5 and 12 more". */
export function lineNumbers(numbers: readonly number[]): string {
  const more = numbers.length - NAMED,
    names = [...numbers.slice(0, NAMED).map(String), ...(more > 0 ? [`${more} more`] : [])];
  return names.length < 2
    ? `line ${names.join("")}`
    : `lines ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export interface DamagedLines {
  readonly file: string;
  /** The numbers of the damaged lines, as the file is now. */
  readonly lines?: readonly number[];
  /** Those of them that still name what was erased. Whose the others are nobody can tell. */
  readonly mayBeErased?: readonly number[];
}

/** What an erase says about them, with what the person can do. */
export function damagedLineWords(
  { file, lines = [], mayBeErased = [] }: DamagedLines,
  shown: (file: string) => string,
): string[] {
  const named = new Set(mayBeErased),
    others = lines.filter((line) => !named.has(line)),
    at = (numbers: readonly number[]): string => `${lineNumbers(numbers)} of ${shown(file)}`;
  return [
    ...(mayBeErased.length === 0
      ? []
      : mayBeErased.length === 1
        ? [
            `${at(mayBeErased)} is damaged and still names what was erased: look at it, and delete it there`,
          ]
        : [
            `${at(mayBeErased)} are damaged and still name what was erased: look at them, and delete them there`,
          ]),
    ...(others.length === 0
      ? []
      : others.length === 1
        ? [
            `${at(others)} is damaged, and nobody can tell whose it is: look at it, it can be deleted there`,
          ]
        : [
            `${at(others)} are damaged, and nobody can tell whose they are: look at them, they can be deleted there`,
          ]),
  ];
}
