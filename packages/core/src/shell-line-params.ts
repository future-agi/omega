/**
 * @module shell-line-params
 *
 * `${…}` parameter expansions with an operator, for the shell-line guard's expansion layer
 * (`shell-line-expand.ts`): the forms whose result follows from the variable's value and a literal
 * operand are evaluated exactly as bash would —
 *
 *   `${#X}`  `${X:-w}` `${X-w}`  `${X:=w}` `${X=w}`  `${X:?w}` `${X?w}`  `${X:+w}` `${X+w}`
 *   `${X#p}` `${X##p}` `${X%p}` `${X%%p}`
 *
 * — so `"${f%.log}.txt"` in a loop over `*.log`, or `"${HOME:-/tmp}"`, is checked like any other
 * word instead of being asked about. Everything else (`${!X}`, `${X/a/b}`, `${X:1:2}`, arrays, an
 * operand holding a quote, `$`, a backquote or a backslash, a value the guard does not know) is
 * `unknown`, which the guard reports rather than guesses.
 *
 * Unset versus empty: the guard's `param` returns text for a variable that may be unset-but-read-as-
 * empty (`$9` with fewer arguments), so the forms without `:` — which tell unset from empty — are only
 * evaluated for a NON-empty value, where the two readings agree.
 */
import type { ShellParamValue } from "./shell-line-expand.js";

const UNKNOWN: ShellParamValue = { kind: "unknown" };
const NAME = "([A-Za-z_][A-Za-z0-9_]*|[0-9]+)";
const LENGTH = new RegExp(`^#${NAME}$`);
const OPERATOR = new RegExp(`^${NAME}(:[-=+?]|[-=+?]|##|#|%%|%)([\\s\\S]*)$`);
const NOT_LITERAL = /[$`\\'"]/;

/** The variable a `${…}` expansion reads (`f` for `${f%.log}`, `HOME` for `${#HOME}`), if any. */
export function complexParamName(text: string): string | undefined {
  return new RegExp(`^[#!]?${NAME}`).exec(text)?.[1];
}

/** Evaluate `${text}` against `param`; `unknown` whenever bash's result is not certain. */
export function evaluateComplexParam(text: string, param: (name: string) => ShellParamValue): ShellParamValue {
  const length = LENGTH.exec(text);
  if (length !== null) {
    const value = param(length[1]!);
    return value.kind === "text" ? { kind: "text", text: String([...value.text].length) } : { kind: "digits" };
  }
  if (/^#[@*]$/.test(text)) return { kind: "digits" };
  const match = OPERATOR.exec(text);
  if (match === null) return UNKNOWN;
  const [, name, op, rest] = match as unknown as [string, string, string, string];
  const value = param(name);
  if (value.kind !== "text") return UNKNOWN;
  const set = value.text !== "";
  // The operand as bash would use it: only a plain literal (no quote, `$`, backquote, backslash, `~`).
  const operand = NOT_LITERAL.test(rest) || rest.startsWith("~") ? undefined : rest;
  const literal = (text_: string | undefined): ShellParamValue => (text_ === undefined ? UNKNOWN : { kind: "text", text: text_ });
  switch (op) {
    case ":-":
      return set ? value : literal(operand);
    case "-": case "=": case "?": case ":=": case ":?":
      return set ? value : UNKNOWN;
    case ":+":
      return set ? literal(operand) : { kind: "text", text: "" };
    case "+":
      return set ? literal(operand) : UNKNOWN;
    default: {
      if (operand === undefined) return UNKNOWN;
      const pattern = patternRegExp(operand);
      return pattern === undefined ? UNKNOWN : { kind: "text", text: strip(value.text, pattern, op) };
    }
  }
}

/** A bash pattern (`*`, `?`, literal characters) as an anchored regular expression; `[…]` is not modelled. */
function patternRegExp(pattern: string): RegExp | undefined {
  if (pattern.includes("[")) return undefined;
  let source = "";
  for (const ch of pattern) {
    if (ch === "*") source += "[\\s\\S]*";
    else if (ch === "?") source += "[\\s\\S]";
    else source += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^(?:${source})$`, "u");
}

/** `#` shortest / `##` longest matching prefix removed; `%` shortest / `%%` longest suffix. */
function strip(value: string, pattern: RegExp, op: string): string {
  const chars = [...value];
  const n = chars.length;
  const prefix = (k: number): string => chars.slice(0, k).join("");
  const suffix = (k: number): string => chars.slice(k).join("");
  if (op === "#") { for (let k = 0; k <= n; k += 1) if (pattern.test(prefix(k))) return suffix(k); }
  else if (op === "##") { for (let k = n; k >= 0; k -= 1) if (pattern.test(prefix(k))) return suffix(k); }
  else if (op === "%") { for (let k = n; k >= 0; k -= 1) if (pattern.test(suffix(k))) return prefix(k); }
  else { for (let k = 0; k <= n; k += 1) if (pattern.test(suffix(k))) return prefix(k); }
  return value;
}
