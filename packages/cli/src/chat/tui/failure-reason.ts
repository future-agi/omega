/** Which line of an output says why its command failed. */
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { regExpTest } from "../../own-fields.js";

export function plainLine(line: string): string {
  return sanitizeExternalTerminalText(line).replaceAll("\t", "  ").trimEnd();
}

/** No line without one of these says why. Most lines are plain output and are not looked at any further. */
const QUICK_RE =
  /error|fail|fatal|panic|exception|[✖✗✘×]|not ok|not found|no such file|denied|^\s*E {2}|npm ERR|:\d+:\d+: /iu;
/** `TypeError: …`, `Error 2`, `error: …`, `error TS2322: …`; not the name of a file such as `src/Error.tsx`. */
const ERROR_RE =
  /(?<![\w/.-])\w*Error\b(?!\.\w|[\w/-])|(?<![\w/.-])(?:error|ERROR)(?: ?\[[^\]]*\]| [A-Z]+\d+)?:|^(?:[\w.]+\.)?\w*Exception: \S|^Exception in thread \S/u;
/** `Error table: 3 columns`: what a program tells about errors, and none that it had. */
const ABOUT_ERRORS_RE =
  /\berrors? (?:tables?|rates?|counts?|logs?|reports?|budgets?|handling|handlers?|pages?|types?|levels?|summary|boundary|columns?|tracking|monitoring)\b/giu;
const FAILED_RE = /(?<![\w/.-])failed\b(?![\w./-]| ?[:=] ?0\b)/iu;
const NONE_FAILED_RE = /\b(?:0|no|none|nothing|never) (?:\w+ )?(?:failed|errors?)\b/iu;
const FATAL_RE = /^(?:[\w./-]+: )?(?:fatal|panic)(?: error)?: ?\S/iu;
/** What a shell or a small program says of something that is not there: `cat: a.txt: No such file or directory`. */
const NOT_THERE_RE = /: (?:(?:command )?not found|No such file or directory|Permission denied)$/u;
/** What git says when it cannot do its part. */
const GIT_FATAL_RE = /^fatal: \S/u;
/** `3:1  error  x is never used`, below the name of the file. */
const LINTER_RE = /^\s*\d+:\d+\s+error\s+\S/u;
/** `./main.go:5:2: undefined: cart`, as many compilers write it. */
const COMPILER_RE =
  /^(?:[A-Za-z]:)?[\w@+./\\-]+\.\w{1,5}:\d+:\d+: (?!(?:warning|note|info|hint)\b)\S/iu;
/** A line that says of itself that something went well: names of tests often have "error" and "failed" in them. */
const WENT_WELL_RE =
  /^[^\p{L}\p{N}]*(?:[✓✔√☑]|(?:ok|PASS(?:ED)?)(?![\p{L}\p{N}]))|(?:\.{3} ok| PASSED(?: +\[ *\d+%\])?)$/u;
/** The mark that test programs, npm and pytest put in front of what went wrong. */
const WENT_WRONG_RE =
  /^\s*(?:[✖✗✘×]\s|(?:--- )?FAIL(?:ED)?(?![\p{L}\p{N}])|not ok\b|E {2,}\S|\d+ failing\b|(?:#\d+ [\d.]+ )?npm (?:error|ERR!) )/u;
/** A line of the program itself, quoted above its message: `throw new Error("…")`. */
const QUOTED_CODE_RE = /^\W*(?:\d+\W+)?(?:throw|raise)\b|\b(?:raise \w+|throw new \w+)\(/u;
/** `at load (/srv/a.js:3:5)`: where a program was, and `# Subtest: …`, the name of a test. */
const PLACE_RE =
  /^\s*at (?:.+ )?\(?(?:(?:file|node|https?):|[A-Za-z]:|\.{0,2}\/|[\w.$-]+\.\w+:|<anonymous>|native).*$|^\s*# Subtest: /u;
const isPlace = (line: string): boolean => PLACE_RE.test(line.slice(0, 500));
/** What Omega puts into an output that is too long for the model. */
const OWN_NOTE_RE = /^\[(?:Output too long to show whole:|… )/u;

/** Whether a line that a command printed says why it failed. */
export function saysWhy(text: string): boolean {
  if (WENT_WELL_RE.test(text) || isPlace(text)) return false;
  if (WENT_WRONG_RE.test(text)) return true;
  if (QUOTED_CODE_RE.test(text) || OWN_NOTE_RE.test(text)) return false;
  if ([FATAL_RE, NOT_THERE_RE, COMPILER_RE, LINTER_RE].some((words) => words.test(text)))
    return true;
  const words = text.replace(ABOUT_ERRORS_RE, "");
  return ERROR_RE.test(words) || (FAILED_RE.test(words) && !NONE_FAILED_RE.test(words));
}

/** `x Build failed in 120ms`, `error during build:`: that it failed, which everybody knows by then. The reason stands somewhere else. */
const ONLY_FAILED_RE =
  /^\W*(?:x )?(?:the )?(?:(?:build|bundling|command|compil(?:e|ation|ing)|deploy(?:ment)?|generation|hook|install(?:ation)?|job|lint(?:ing)?|migration|pipeline|process|publish(?:ing)?|run|script|stage|step|suites?|target|tasks?|tests?|transform|type ?check(?:ing)?|checks?) ){0,3}(?:has |have )?failed(?: (?:in|after) [\d.]+ ?(?:ms|s|m|min|sec\w*))?(?: with .*)?\W*$/iu;
const ONLY_FOLLOWS_RE =
  /ELIFECYCLE|\berrno -?\d+|\bnpm (?:error|ERR!) (?:code|syscall|errno|path|dest|command|cwd|A complete log|Lifecycle script)\b|\bnot recoverable\b|(?:\bError|\bCode) \d+$|\bdue to (?:\d+ )?previous\b|\bcommand failed\b|\bexit(?:ed)?(?: with)?(?: an?)?(?: non-zero)? (?:code|status)\b|\bdid not complete successfully\b|\bto rerun pass\b|\(\d+ tests? \| \d+ failed\b/iu;
/** The program told of a problem and did its work all the same. */
const WENT_ON_RE =
  /\b(?:going on|goes on|continuing|carrying on|ignor(?:ed|ing)|skipp(?:ed|ing)|fall(?:s|ing) back|using (?:the )?(?:defaults?|fallback)|retry(?:ing)?|trying again|will try|non-?fatal|not fatal)\b/iu;
/** The last word of a program that ends badly. */
const LAST_WORD_RE = /^(?:[\w./-]+: )?(?:fatal|panic|error|[A-Z]\w*(?:Error|Exception)): ?\S/iu;
/** The word such a line begins with. Two lines with the same one are of one kind (`error: a.js has no title`), and the first counts. */
const kindOf = (line: string): string | undefined =>
  /^(?:[\w./-]+: )?(\w+): ?\S/u.exec(line)?.[1]?.toLowerCase();
/** `TypeError: …`, `error TS2322: …`, `error[E0425]: …`: an error with a name of its own says more than the last word behind it. */
const HAS_A_NAME_RE =
  /\b(?!Error\b)[A-Z]\w*(?:Error|Exception)\b|\berror(?: ?\[[A-Z]+\d+\]| [A-Z]+\d+)\b/u;
/** Part of what stands above it: a frame, a quoted line, a table of a compiler. */
const BELONGS_RE = /^(?:\s|\d+ *\||[|=>^~+-])/u;

/** A program that prints so much after an error did not end because of it. */
const WENT_ON_LINES = 5;
/** So many lines may stand behind its last word. */
const BEHIND_LAST_WORD = 2;
/** Nothing in a line behind this says why. */
const REACH = 8_192;

/**
 * Where the line begins that says why a command failed, between `start` and `end`. That is the first one, because what stands behind
 * it is often only what followed from it. A small thing that was not there, such as a file for `rm`, counts only when no other line
 * says why. A problem that the program went on from comes behind that, and a line that only says that it failed at the end. When the
 * program went on after an error without a name and has a last word of its own, that one counts.
 */
export function reasonIn(text: string, start = 0, end = text.length): number | undefined {
  let first: number | undefined;
  let hasName = false;
  let kind: string | undefined;
  let small: number | undefined;
  let only: number | undefined;
  let wentOn: number | undefined;
  let last: number | undefined;
  let ordinary = 0;
  let behind = 0;
  /** The line before says only that it failed and ends in a colon, so this one says why. */
  let isNext = false;
  for (let from = start; from < end; ) {
    const newline = text.indexOf("\n", from);
    const to = newline === -1 || newline > end ? end : newline;
    const raw = text.slice(from, Math.min(to, from + REACH));
    const at = from;
    from = to + 1;
    if (raw.trim() === "") continue;
    behind += 1;
    if (!isNext && !QUICK_RE.test(raw)) {
      if (first !== undefined && !BELONGS_RE.test(raw)) ordinary += 1;
      continue;
    }
    const line = plainLine(raw);
    const isAnswer = isNext && !isPlace(line) && !BELONGS_RE.test(line);
    isNext = false;
    /** `error during build:`: the reason stands behind it. */
    const isHead = /^error\b[^:]{0,40}:$/iu.test(line);
    if (!isAnswer && !isHead && !saysWhy(line)) {
      if (first !== undefined && !BELONGS_RE.test(line)) ordinary += 1;
      continue;
    }
    if (ONLY_FAILED_RE.test(line) || isHead) {
      only ??= at;
      isNext = first === undefined && line.endsWith(":");
    } else if (ONLY_FOLLOWS_RE.test(line)) only ??= at;
    else if (WENT_ON_RE.test(line)) wentOn ??= at;
    else if (first === undefined && isSmall(line)) small ??= at;
    else if (first === undefined) {
      first = at;
      hasName = regExpTest(HAS_A_NAME_RE, line);
      kind = kindOf(line);
      ordinary = 0;
    } else if (
      !hasName &&
      ordinary >= WENT_ON_LINES &&
      LAST_WORD_RE.test(line) &&
      kindOf(line) !== kind
    ) {
      last = at;
      behind = 0;
    }
  }
  if (last !== undefined && behind <= BEHIND_LAST_WORD) return last;
  return first ?? small ?? wentOn ?? only;
}

/** Known only as something that is not there. */
const isSmall = (line: string): boolean =>
  !WENT_WRONG_RE.test(line) && (NOT_THERE_RE.test(line) || GIT_FATAL_RE.test(line));
