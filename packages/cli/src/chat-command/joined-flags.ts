/**
 * `--flag=value` at the launch of `omega chat`. Up to 1.9 chat accepted that form for every flag that takes a value, and
 * passed over most of them without a word. Scripts have such flags, so they are still passed over, now with a line on stderr
 * that names the two-word form. Two count: `--backend=<name>` and `--model=<id>`.
 */

import { chatLaunchFlagTakesValue } from "./launch-flag-redirects.js";
import { CHAT_TUI_BOOL_FLAGS, CHAT_TUI_VALUE_FLAGS } from "./tui-routing.js";

/** Stands where a flag was passed over, so that the words before and after it are read as if the flag were still there. */
export const PASSED_OVER_TOKEN = "--(passed over)";

type TwoWordForm = readonly [value: string, limits?: "limit"];

/** The flags 1.9.0 passed over in this form, and how to write each. A `limit` is one somebody may count on. */
const PASSED_OVER: ReadonlyMap<string, TwoWordForm> = new Map<string, TwoWordForm>([
  ["--session", ["<id>"]],
  ["--workspace", ["<dir>"]],
  ["--project", ["<id>"]],
  ["--workspace-id", ["<id>"]],
  ["--memory-store", ["<file>"]],
  ["--session-store", ["<file>"]],
  ["--brain-dir", ["<dir>"]],
  ["--context-store", ["<file>"]],
  ["--context-repair-policy-record-store", ["<file>"]],
  ["--atif-path", ["<file>"]],
  ["--forged-tool-store", ["<file>"]],
  ["--effort", ["<level>"]],
  ["--reasoning-effort", ["<level>"]],
  ["--learning", ["on|off", "limit"]],
  ["--max-turns", ["<n>", "limit"]],
  ["--max-retries", ["<n>", "limit"]],
  ["--token-budget", ["<n>", "limit"]],
  ["--cost-budget-usd", ["<n>", "limit"]],
  ["--context-window", ["<n>", "limit"]],
  ["--max-output-tokens", ["<n>", "limit"]],
]);

/** The flag of a `--flag=value` token that chat passes over, or undefined. An empty value is refused, as before. */
export function passedOverFlag(token: string): string | undefined {
  const flag = /^(--[a-z-]+)=.*\S/su.exec(token)?.[1];
  return flag !== undefined && PASSED_OVER.has(flag) ? flag : undefined;
}

/**
 * One line for each flag of `flags` (what stands before `--`) that chat passes over. The value is not repeated. A flag
 * that is there in two words too is in force, so it gets no line. A switch takes no value, so `--preaction-deny=true`
 * protects nothing: it gets a line too, unless its value says off.
 */
export function passedOverLines(flags: readonly string[], workspace: string): readonly string[] {
  const lines = flags.flatMap((token) => {
    const [, named = "", value = ""] = /^(--[a-z-]+)=(.*)$/su.exec(token) ?? [];
    if (named !== "--continue" && CHAT_TUI_BOOL_FLAGS.includes(named) && !flags.includes(named)) {
      const off = ["false", "0", "no", "off"].includes(value.trim().toLowerCase());
      return off
        ? []
        : [
            `omega chat: ${named}=<value> is NOT in force: this flag takes no value. Write ${named}.\n`,
          ];
    }
    const flag = passedOverFlag(token);
    if (flag === undefined || flags.includes(flag)) return [];
    const [form, limits] = PASSED_OVER.get(flag)!;
    const what =
      limits === "limit"
        ? "is NOT in force: chat does not read this form."
        : "was left out: chat does not read this form.";
    const folder = flag === "--workspace" ? ` This chat works in ${workspace}.` : "";
    return [`omega chat: ${flag}=<value> ${what}${folder} Write ${flag} ${form}.\n`];
  });
  return [...new Set(lines)];
}

/** Letters other command-line chats have. Chat never read them, and the word after one was part of the message. */
const LONG_FORM: ReadonlyMap<string, string> = new Map([
  ["-b", "--backend <name>"],
  ["-m", "--model <id>"],
  ["-s", "--session <id>"],
  ["-w", "--workspace <dir>"],
]);

/** One line for each of these letters in `flags` (what stands before `--`), alone or as `-m=<value>`. The value is not repeated. */
export function shortFlagLines(flags: readonly string[]): readonly string[] {
  const letters = new Set<string>();
  for (let index = 0; index < flags.length; index += 1) {
    const token = flags[index]!;
    const letter = token.slice(0, 2);
    if (LONG_FORM.has(letter) && (token.length === 2 || token[2] === "=")) letters.add(letter);
    // The word after a flag that takes a value is that value, and the one after --continue is read as a title.
    const next = flags[index + 1];
    const takesNext =
      token === "--continue" || chatLaunchFlagTakesValue(token, CHAT_TUI_VALUE_FLAGS);
    if (takesNext && next !== undefined && !next.startsWith("--")) index += 1;
  }
  return [...letters].map(
    (letter) =>
      `omega chat: ${letter} was left out: chat has no such flag, and a word after it is part of the message. Write ${LONG_FORM.get(letter)}.\n`,
  );
}
