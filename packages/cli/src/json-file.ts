import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

/**
 * The one way the CLI reads a JSON, YAML or .env file that a person wrote. Windows PowerShell 5.1 saves UTF-16 with `>`
 * and Out-File, and UTF-8 with a byte order mark with `-Encoding UTF8`; Notepad can do both. JSON.parse refuses all of
 * them. Files Omega writes for itself do not need this. No Omega import here: the first frame of `omega chat` loads it.
 */
export function decodeTextFile(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)))
      .swap16()
      .toString("utf16le");
  }
  return bytes.toString("utf8").replace(/^\uFEFF/u, "");
}

export async function readTextFile(file: string): Promise<string> {
  return decodeTextFile(await readFile(file));
}

export function readTextFileSync(file: string | number): string {
  return decodeTextFile(readFileSync(file));
}

/** JSON.parse with a SyntaxError that says where to look and what to change, and never quotes the text: it can hold a key. */
export function parseJsonText(
  text: string,
  reviver?: (key: string, value: unknown) => unknown,
): unknown {
  try {
    return JSON.parse(text, reviver) as unknown;
  } catch {
    throw new SyntaxError(jsonSyntaxReason(text));
  }
}

export function readJsonFileSync(file: string | number): unknown {
  return parseJsonText(readTextFileSync(file));
}

/** Why `text` is not JSON: the place by position, line and column, and the fix when the character there gives it away. */
export function jsonSyntaxReason(text: string): string {
  const { at, wants } = firstProblem(text);
  if (text.trim() === "") return "unexpected end of JSON input: the file is empty";
  if (at >= text.length) return 'unexpected end of JSON input: a closing }, ] or " is missing';
  const before = text.slice(0, at);
  const line = before.split("\n").length;
  const fix = fixAt(text[at]!, before.trimEnd().at(-1), wants);
  return `invalid JSON syntax at position ${at} (line ${line} column ${at - before.lastIndexOf("\n")})${fix === undefined ? "" : `: ${fix}`}`;
}

/** What JSON allows where the text goes wrong. */
type Wants =
  "a value" | "a name" | "a colon" | "a comma" | "an escape" | "a string character" | "the end";

function fixAt(found: string, previous: string | undefined, wants: Wants): string | undefined {
  if (wants === "an escape") return "write \\\\ for each \\, as in C:\\\\work";
  if (wants === "a string character")
    return 'close the " on the line where it opens, and write a line break as \\n';
  if ((found === "}" || found === "]") && previous === ",") return "remove the comma before it";
  if (found === "/" || found === "#") return "JSON has no comments, remove it";
  if ("'`\u201c\u201d\u201e\u2018\u2019".includes(found)) return 'use plain double quotes (")';
  if (wants === "the end") return "the JSON is complete before this, remove what follows";
  if (wants === "a colon") return "a : is missing before it";
  if (wants === "a comma" && /["{[\w-]/u.test(found)) return "a comma is missing before it";
  if (wants === "a name" && /\w/u.test(found)) return 'put the name in double quotes (")';
  return undefined;
}

/** The first character JSON does not allow, as JSON.parse finds it; it does not always name the place. */
function firstProblem(text: string): { readonly at: number; readonly wants: Wants } {
  let at = 0;
  let wants: Wants = "a value";
  const skipSpace = (): void => {
    while (at < text.length && " \t\r\n".includes(text[at]!)) at += 1;
  };
  const string = (): boolean => {
    for (at += 1; at < text.length; at += 1) {
      const char = text[at]!;
      if (char === '"') {
        at += 1;
        return true;
      }
      if (char < " ") {
        wants = "a string character";
        return false;
      }
      if (char !== "\\") continue;
      at += 1;
      if (
        at < text.length &&
        !(text[at] === "u"
          ? /^[0-9a-f]{4}$/iu.test(text.slice(at + 1, at + 5))
          : '"\\/bfnrt'.includes(text[at]!))
      ) {
        wants = "an escape";
        return false;
      }
    }
    return false;
  };
  const value = (): boolean => {
    wants = "a value";
    skipSpace();
    const open = text[at];
    if (open === '"') return string();
    if (open !== "{" && open !== "[") {
      const word = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/uy;
      word.lastIndex = at;
      if (!word.test(text)) return false;
      at = word.lastIndex;
      return true;
    }
    const close = open === "{" ? "}" : "]";
    at += 1;
    skipSpace();
    if (text[at] === close) {
      at += 1;
      return true;
    }
    for (;;) {
      if (open === "{") {
        wants = "a name";
        skipSpace();
        if (text[at] !== '"' || !string()) return false;
        wants = "a colon";
        skipSpace();
        if (text[at] !== ":") return false;
        at += 1;
      }
      if (!value()) return false;
      wants = "a comma";
      skipSpace();
      if (text[at] === close) {
        at += 1;
        return true;
      }
      if (text[at] !== ",") return false;
      at += 1;
    }
  };
  if (value()) {
    wants = "the end";
    skipSpace();
  }
  return { at, wants };
}

/** The byte order mark at the start of a file, which `decodeTextFile` leaves out. */
export function byteOrderMark(bytes: Buffer): "utf8" | "utf16" | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf8";
  const [first, second] = bytes;
  return (first === 0xff && second === 0xfe) || (first === 0xfe && second === 0xff)
    ? "utf16"
    : undefined;
}

/** {@link parseJsonText} of the text of `file`, for a caller that shows the error as it is: a fault names the file too. */
export function parseJsonOfFile(text: string, file: string): unknown {
  try {
    return parseJsonText(text);
  } catch (error) {
    throw new SyntaxError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
}
