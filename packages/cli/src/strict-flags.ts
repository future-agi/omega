/**
 * STRICT FLAG PARSING FOR A COMMAND THAT READS ITS FLAGS BY LITERAL LOOKUP.
 *
 * Most `omega` commands read flags with `valueAfter(args, flag)` and `hasFlag(args, flag)`, so a flag
 * the command does not read is dropped without a word, and so is the `--flag=value` spelling (the
 * lookup searches for the bare `--flag` token). On a gate that is the worst failure: `omega run --spec S
 * --polcy release` and `omega run --spec S --policy=release` both ran the stub scaffold the release
 * policy blocks and exited 0, and `omega release create --polcy release` recorded a `ready` release
 * under the `development` policy.
 *
 * A command that adopts this module declares every flag it reads, as data: which take a value and which
 * are switches. {@link parseStrictFlags} then runs before the command does anything:
 *
 * - a flag outside the table is refused, with the closest known flag as a did-you-mean;
 * - `--flag=value` becomes `--flag value` for a value flag, so the readers downstream see it;
 * - `--switch=value` is refused, since a switch takes no value;
 * - a value flag needs a value: the next token, or the text after `=`. Given last, followed by a token that
 *   starts with `--` (another flag, or the bare `--`), or as `--flag=` with nothing after the `=`, it is
 *   refused with `<command>: <flag> needs a value.` Given last, it used to be read as not given: `omega
 *   release create --spec S --policy` recorded the release under `development`, and `omega run ... --policy`
 *   ran with no contract policy. An empty value, `--flag ""` or `--flag=`, is refused the same way. A value
 *   that starts with `--` is given as `--flag=--value`;
 * - everything after a bare `--` passes through unchecked.
 *
 * Positional arguments are not checked: each command still decides what a stray word means.
 */

/** The flags one command (or one command family) reads. */
export interface StrictFlagTable {
  /** The command as a user types it, for messages: `omega run`, `omega release`. */
  readonly command: string;
  /** Flags that take the next token (unless it is empty or starts with `--`) or the text after `=` as their value. */
  readonly valueFlags: readonly string[];
  /** Flags that take no value. */
  readonly booleanFlags: readonly string[];
}

/** One refused token. */
export interface StrictFlagProblem {
  /** The token as typed, `--polcy` or `--json=yes`. */
  readonly token: string;
  /** The flag name the token spells, without any `=value`. */
  readonly flag: string;
  /**
   * `unknown`: no such flag. `value-on-switch`: `--switch=value`. `missing-value`: a value flag given last,
   * followed by a token that starts with `--`, or given an empty value (`--flag ""` or `--flag=`).
   */
  readonly kind: "unknown" | "value-on-switch" | "missing-value";
  /** The closest known flag, when one is near enough to be a plausible intent. */
  readonly suggestion?: string;
}

/** What {@link parseStrictFlags} returns. */
export type StrictFlagParse =
  | { readonly ok: true; readonly args: string[] }
  | { readonly ok: false; readonly command: string; readonly problems: readonly StrictFlagProblem[]; readonly message: string };

/** Exit code for a refused command line: a usage error, as `omega mcp`, `omega doctor` and `omega hub` use. */
export const STRICT_FLAG_EXIT_CODE = 2;

/**
 * Checks `args` against `table` and returns them with every `--flag=value` split into two tokens, or the
 * problems and the message to print. Pure: it reads nothing and writes nothing.
 */
export function parseStrictFlags(args: readonly string[], table: StrictFlagTable): StrictFlagParse {
  const valueFlags = new Set(table.valueFlags);
  const booleanFlags = new Set(table.booleanFlags);
  const out: string[] = [];
  const problems: StrictFlagProblem[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      out.push(...args.slice(index));
      break;
    }
    if (!token.startsWith("--") || token.length === 2) {
      out.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const flag = equals > 0 ? token.slice(0, equals) : token;
    if (valueFlags.has(flag)) {
      // `--flag=--value` is the one way to give a value that starts with `--`; a separate `--...` token is a flag.
      const value = equals > 0 ? token.slice(equals + 1) : args[index + 1];
      // An empty value, `--flag ""` or `--flag=`, is no value either.
      if (value === undefined || value.length === 0 || (equals < 0 && value.startsWith("--"))) {
        problems.push({ token: shownToken(token), flag, kind: "missing-value" });
        if (value === "" && equals < 0) index += 1; // the empty token was this flag's value, not a positional argument
        continue;
      }
      out.push(flag, value);
      if (equals < 0) index += 1;
      continue;
    }
    if (booleanFlags.has(flag)) {
      if (equals > 0) {
        problems.push({ token: shownToken(token), flag, kind: "value-on-switch" });
      } else {
        out.push(flag);
      }
      continue;
    }
    const suggestion = suggestFlag(flag, [...table.valueFlags, ...table.booleanFlags]);
    problems.push({ token: shownToken(token), flag: shownToken(flag), kind: "unknown", ...(suggestion !== undefined ? { suggestion } : {}) });
  }
  if (problems.length === 0) {
    return { ok: true, args: out };
  }
  return { ok: false, command: table.command, problems, message: formatStrictFlagProblems(table.command, problems) };
}

/**
 * A refused token as the message and the `--json` problems show it: secret shapes in it masked, so
 * `--api-key=sk-…` or `--json=<a key>` given by mistake is not printed back to the terminal or a CI log.
 */
function shownToken(token: string): string {
  return redactWithKnownValues(token);
}

/**
 * Reports a refused command line and returns {@link STRICT_FLAG_EXIT_CODE}. With `json`, `out` gets
 * `{ ok: false, error: { code: "unknown-flag", command, message, problems } }`; otherwise the message goes
 * to standard error. `unknown-flag` is the code of every refusal here; each problem's `kind` says which.
 */
export function refuseStrictFlags(
  out: { write(chunk: string): unknown },
  json: boolean,
  refusal: Extract<StrictFlagParse, { readonly ok: false }>,
  errOut: { write(chunk: string): unknown } = process.stderr
): number {
  if (json) {
    const error = { code: "unknown-flag", command: refusal.command, message: refusal.message.trim(), problems: refusal.problems };
    out.write(`${JSON.stringify({ ok: false, error }, null, 2)}\n`);
  } else {
    errOut.write(refusal.message);
  }
  noteExitReason("usage"); return STRICT_FLAG_EXIT_CODE;
}

/** The message for refused tokens: one line per token, then where the options are listed. */
export function formatStrictFlagProblems(command: string, problems: readonly StrictFlagProblem[]): string {
  const lines = problems.map((problem) => {
    if (problem.kind === "value-on-switch") {
      return `${command}: ${problem.flag} takes no value (got ${problem.token}).`;
    }
    if (problem.kind === "missing-value") {
      return `${command}: ${problem.flag} needs a value.`;
    }
    return `${command}: unknown flag ${problem.flag}${problem.suggestion !== undefined ? ` (did you mean ${problem.suggestion}?)` : ""}.`;
  });
  lines.push(`Nothing was run. \`${command} --help\` lists its options.`);
  return `${lines.join("\n")}\n`;
}

/**
 * The known flag nearest to `flag` by edit distance (a swap of two neighbouring letters counts as one
 * edit), when it is within 2 edits for a flag of up to 8 characters and 3 for a longer one; else undefined.
 */
export function suggestFlag(flag: string, known: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of known) {
    const distance = editDistance(flag, candidate);
    if (distance < bestDistance || (distance === bestDistance && best !== undefined && candidate < best)) {
      best = candidate;
      bestDistance = distance;
    }
  }
  const threshold = flag.length <= 8 ? 2 : 3;
  return bestDistance <= threshold ? best : undefined;
}

function editDistance(a: string, b: string): number {
  const rows: number[][] = Array.from({ length: a.length + 1 }, (_, i) => {
    const row = new Array<number>(b.length + 1).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= b.length; j += 1) rows[0]![j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const row = rows[i]!;
    const previous = rows[i - 1]!;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, rows[i - 2]![j - 2]! + 1);
      }
      row[j] = value;
    }
  }
  return rows[a.length]![b.length]!;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { noteExitReason } from "./telemetry/exit-reason.js"; import { redactWithKnownValues } from "./environment-variable-name.js";
