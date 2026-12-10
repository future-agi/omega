// Where and why a JSON text does not parse, in plain words (one concern, pure): the input box says it while the person
// types, at the line it is on, instead of the parser's "Unexpected token } in JSON at position 41". It reads the text
// itself rather than the engine's message, so the words are the same in every browser.

export interface JsonProblem {
  /** The line the problem is on, counting from 1. */
  readonly line: number;
  /** What is wrong and what to do, without the line: "a value is missing after the colon". */
  readonly message: string;
  /**
   * The text only stops early: whatever was typed so far could still become JSON (an open `{`, a value after a colon, a
   * word or number not finished). The box does not call that a mistake while it is typed, and Run still does.
   */
  readonly unfinished: boolean;
}

class Stop extends Error {
  constructor(readonly at: number, readonly why: string, readonly unfinished: boolean) { super(why); }
}

const WHITESPACE = /[ \t\n\r]/;
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/;

function lineOf(text: string, at: number): number {
  let line = 1;
  for (let index = 0; index < Math.min(at, text.length); index += 1) if (text[index] === "\n") line += 1;
  return line;
}

/** What the character at `at` is, for a sentence: "the end of the text", "}", "a letter". */
function seen(text: string, at: number): string {
  const char = text[at];
  return char === undefined ? "the end of the text" : `“${char}”`;
}

/** The problem with `text` as JSON, or undefined when it parses (an empty or blank text has none: nothing is typed yet). */
export function jsonProblem(text: string): JsonProblem | undefined {
  if (text.trim() === "") return undefined;
  let at = 0;
  const skip = () => { while (at < text.length && WHITESPACE.test(text[at]!)) at += 1; };
  const before = () => {
    let index = at - 1;
    while (index >= 0 && WHITESPACE.test(text[index]!)) index -= 1;
    return index >= 0 ? text[index] : undefined;
  };
  const fail = (why: string, where = at, unfinished = false): never => { throw new Stop(where, why, unfinished); };
  const ended = () => at >= text.length;

  const string = (): void => {
    const start = at;
    at += 1;
    while (at < text.length) {
      const char = text[at]!;
      if (char === "\"") { at += 1; return; }
      if (char === "\n") fail("this text is missing its closing double quote", start);
      if (char === "\\") {
        const next = text[at + 1];
        if (next === undefined || !"\"\\/bfnrtu".includes(next)) fail("a backslash in the text must be followed by n, t, \", \\ or a u code");
        at += next === "u" ? 6 : 2;
        continue;
      }
      at += 1;
    }
    fail("this text is missing its closing double quote", start, true);
  };

  const value = (): void => {
    skip();
    const char = text[at];
    if (char === undefined) return fail(before() === ":" ? "a value is missing after the colon" : before() === "," ? "a value is missing after the comma" : "a value is missing here", at, true);
    if (char === "{") return object();
    if (char === "[") return array();
    if (char === "\"") return string();
    if (char === "'") return fail("use double quotes (\") around text, not single quotes");
    if (char === "}" || char === "]") {
      return fail(before() === "," ? `remove the comma before ${char}` : before() === ":" ? "a value is missing after the colon" : `a value is missing before ${char}`);
    }
    if (char === ",") return fail("a value is missing before the comma");
    for (const word of ["true", "false", "null"]) {
      if (text.startsWith(word, at) && !/[A-Za-z0-9_]/.test(text[at + word.length] ?? "")) { at += word.length; return; }
    }
    const number = NUMBER.exec(text.slice(at));
    if (number !== null) { at += number[0].length; return; }
    // A number still being typed ("-", "1.", "2e") or a word that may become true, false or null.
    if (/^-?\d*\.?([eE][+-]?)?\d*\s*$/.test(text.slice(at)) && /[-\d]/.test(char)) return fail("this number is not finished", at, true);
    if (/[A-Za-z_]/.test(char)) {
      let end = at;
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end]!)) end += 1;
      const word = text.slice(at, end);
      const partial = text.slice(end).trim() === "" && ["true", "false", "null"].some((name) => name.startsWith(word));
      return fail(`“${word}” is not a value: put text in double quotes, or use true, false or null`, at, partial);
    }
    return fail(`${seen(text, at)} cannot start a value here`);
  };

  const object = (): void => {
    const open = at;
    at += 1;
    skip();
    if (text[at] === "}") { at += 1; return; }
    for (;;) {
      skip();
      const char = text[at];
      if (char === undefined) return fail("the { opened here is never closed: add a } at the end", open, true);
      if (char === "}" && before() === ",") return fail("remove the comma before }");
      if (char !== "\"") {
        if (char === "'") return fail("use double quotes (\") around the name, not single quotes");
        if (/[A-Za-z_]/.test(char)) return fail("put the name in double quotes, like \"name\": value");
        return fail(`a name in double quotes is expected here, not ${seen(text, at)}`);
      }
      string();
      skip();
      if (text[at] !== ":") return fail(text[at] === undefined ? "the { opened here is never closed: add a } at the end" : `a colon is missing after the name, found ${seen(text, at)}`, text[at] === undefined ? open : at, ended());
      at += 1;
      value();
      skip();
      const next = text[at];
      if (next === ",") { at += 1; continue; }
      if (next === "}") { at += 1; return; }
      return fail(next === undefined ? "the { opened here is never closed: add a } at the end" : `a comma or a closing } is expected here, found ${seen(text, at)}`, next === undefined ? open : at, ended());
    }
  };

  const array = (): void => {
    const open = at;
    at += 1;
    skip();
    if (text[at] === "]") { at += 1; return; }
    for (;;) {
      skip();
      if (text[at] === undefined) return fail("the [ opened here is never closed: add a ] at the end", open, true);
      if (text[at] === "]" && before() === ",") return fail("remove the comma before ]");
      value();
      skip();
      const next = text[at];
      if (next === ",") { at += 1; continue; }
      if (next === "]") { at += 1; return; }
      return fail(next === undefined ? "the [ opened here is never closed: add a ] at the end" : `a comma or a closing ] is expected here, found ${seen(text, at)}`, next === undefined ? open : at, ended());
    }
  };

  try {
    value();
    skip();
    if (at < text.length) fail(`there is extra text after the JSON ends, starting at ${seen(text, at)}`, at, /^(\.\d*|\.?\d*[eE][+-]?\d*)$/.test(text.slice(at)) && /\d$/.test(text.slice(0, at)));
    return undefined;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return { line: lineOf(text, error.at), message: error.why, unfinished: error.unfinished };
  }
}

/** A problem as one sentence for the box: "Line 3: a value is missing after the colon." Text that only stops early says "Unfinished, line 3: ...". The same words show while typing and on Run. */
export function jsonProblemWords(problem: JsonProblem): string {
  return `${problem.unfinished ? "Unfinished, line" : "Line"} ${problem.line}: ${problem.message}.`;
}

/** What a valid JSON text sends when its top level is not an object, said before Run ("This sends a list, not an object."); undefined for an object or text that is not JSON. */
export function sendsNote(text: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return undefined;
  const what = Array.isArray(value) ? "a list" : typeof value === "string" ? "a text value" : typeof value === "number" ? "a number" : typeof value === "boolean" ? "true or false" : "null";
  return `This sends ${what}, not an object.`;
}

/** The character range of line `line` (from 1) in `text`, without its line break: what "Show line 4" selects in the box. */
export function lineRange(text: string, line: number): { readonly start: number; readonly end: number } {
  let start = 0;
  for (let current = 1; current < line; current += 1) {
    const next = text.indexOf("\n", start);
    if (next < 0) return { start: text.length, end: text.length };
    start = next + 1;
  }
  const end = text.indexOf("\n", start);
  return { start, end: end < 0 ? text.length : end };
}
