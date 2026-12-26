/**
 * Values in a command that Omega shows for copying. A person pastes such a line whole, into sh, cmd or PowerShell, often
 * without reading it. So a value stands in it only when the shell reads it back as it is written.
 * The CLI's `copy-line-places.test.ts` lists every place that shows a command with a value, and keeps the copies of this
 * file in other packages the same.
 */
import { regExpReplace, regExpTest } from "./own-fields.js";

/** No shell reads any of these as something else, and the word cannot be taken for an option. */
const PLAIN_NAME = /^[A-Za-z0-9_+:./][A-Za-z0-9_@+=:./-]{0,255}$/u;
/** The same with `@` in front, such as `@cf/meta/llama-3.1-8b`. PowerShell takes that for a variable outside quotes. */
const PLAIN_AFTER_AT = /^@[A-Za-z0-9_@+=:./-]{1,255}$/u;
/** The same for an argument, which may begin with a dash. */
const PLAIN = /^[A-Za-z0-9_+:./-][A-Za-z0-9_@+=:./-]*$/u;
/** The name of an environment variable: with `=` in it, `export` would set another one. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/u;

/**
 * Letters and numbers of any script, the space and what else sh, cmd and PowerShell all keep as it is between double
 * quotes. Not `"`, `$`, a backquote, `!` or the curly quotes that PowerShell reads as straight ones; and none of `&`, `|`,
 * `<`, `>`, `^` and `%`: PowerShell takes the quotes off a word without a space, and a cmd file reads the line once more.
 * Not the letters and accents either that Windows can turn into one of these for a program with an old code page, such as
 * U+01C0 into `|`, and none that is not seen. A backslash at the end would take the closing quote with it.
 */
const KEPT_IN_QUOTES =
  /^(?!.*[\u01c0-\u01c3\u02b0-\u036f\p{DI}])[\p{L}\p{M}\p{N} _@+=:.,/\\()[\]{}#~;'-]*[\p{L}\p{M}\p{N} _@+=:.,/()[\]{}#~;'-]$/u;

/**
 * What ends or changes a text in single quotes: an apostrophe, for PowerShell the curly ones too, for fish a backslash at
 * the end; and every character that is not seen.
 */
const ENDS_SINGLE_QUOTES = /['\u2018-\u201b\p{C}\p{DI}\p{Zl}\p{Zp}]|\\$/u;
/**
 * PowerShell puts the home folder in the place of `~`, quoted or not. And it takes the quotes off a word without a space:
 * a `)` would then end a block in a cmd file. Outside Windows sh makes one of two backslashes, so those are refused there.
 */
const CHANGED_ON_WINDOWS = /^~(?:$|[\\/])|^[^ ]*\)[^ ]*$/u;
const LONGEST_PATH = 4096;

/**
 * `value` when it is one plain word, else `stands`, a word in capitals such as MODEL. For every name that a project, a
 * model or a server gives. The sentence around the command gives the name.
 */
export function wordToCopy(value: string, stands: string): string {
  if (regExpTest(PLAIN_NAME, value)) return value;
  return regExpTest(PLAIN_AFTER_AT, value) ? `"${value}"` : stands;
}

/** The name of an environment variable in a command that sets it, else NAME. */
export function variableToCopy(name: string): string {
  return regExpTest(VARIABLE, name) ? name : "NAME";
}

/**
 * A folder or file, or another value that has to stay whole: in double quotes where it needs them, so that one with spaces
 * works in every shell. What double quotes do not keep stands in single quotes, except on Windows, where cmd does not know
 * them. Undefined when no quotes keep all of it, and for one that begins with a dash: it would be an option.
 */
export function quotedToCopy(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return value.startsWith("-") ? undefined : argumentToCopy(value, platform);
}

/** The same for one argument of a whole command, which may be an option, or for a value that can only stand as one. */
export function argumentToCopy(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (value.length > LONGEST_PATH) return undefined;
  if (platform === "win32" ? regExpTest(CHANGED_ON_WINDOWS, value) : value.includes("\\\\"))
    return undefined;
  if (regExpTest(PLAIN, value)) return value;
  if (value === "" || regExpTest(KEPT_IN_QUOTES, value)) return `"${value}"`;
  return platform !== "win32" && !regExpTest(ENDS_SINGLE_QUOTES, value) ? `'${value}'` : undefined;
}

/**
 * In JSON: the placeholder `"<answer>"`, which stays; an escaped quote or backslash; and every other character that
 * could end single quotes, or count for cmd, which does not know them, outside the double quotes, as a `)` does in a block.
 */
const READ_DIFFERENTLY_IN_JSON =
  /"<answer>"|\\["\\]|[\u01c0-\u01c3\u02b0-\u036f\p{DI}]|[^\p{L}\p{M}\p{N} _@+=:.,/\\[\]{}"?!*#~;-]/gu;

/**
 * JSON for an option, in single quotes, which sh and PowerShell keep. A character that a shell could read as something
 * else is written as `\u0027` and the like, so the JSON says the same.
 */
export function jsonToCopy(json: string): string {
  const shown = regExpReplace(json, READ_DIFFERENTLY_IN_JSON, (found: string) => {
    if (found.startsWith('"')) return found;
    const units = (found.startsWith("\\") ? found.slice(1) : found).split("");
    return units.map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  });
  return `'${shown}'`;
}
