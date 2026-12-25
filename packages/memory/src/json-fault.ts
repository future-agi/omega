/**
 * `@omega/memory/json-fault`: what is wrong in a JSON file, without its text. JSON.parse quotes the text around a fault,
 * and in a settings or key file that can be a key. It is here because this package is below all others.
 */

/** Where `text` stops being JSON, as " at line 2 column 5". */
export function jsonFaultPlace(text: string): string {
  const refusal = (end: number): string => {
    try {
      JSON.parse(text.slice(0, end));
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };
  const whole = refusal(text.length);
  const named = / at position (\d+)(?: \(line \d+ column \d+\))?$/u.exec(whole)?.[1];
  let at = named === undefined ? text.length : Number(named);
  if (named === undefined && whole.endsWith("is not valid JSON")) {
    // A character that JSON does not allow has no position: the shortest start of the text with this fault ends with it.
    for (let before = 0; at - before > 1; ) {
      const middle = Math.floor((at + before) / 2);
      if (refusal(middle).endsWith("is not valid JSON")) at = middle;
      else before = middle;
    }
    at -= 1;
  }
  const lines = text.slice(0, at).split("\n");
  return ` at line ${lines.length} column ${lines.at(-1)!.length + 1}`;
}

/** JSON.parse of the text of `file`. The error names the file and the place. */
export function parseJsonOfFile(text: string, file: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SyntaxError(`${file} is not valid JSON${jsonFaultPlace(text)}`);
  }
}
