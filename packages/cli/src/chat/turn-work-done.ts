/**
 * What a turn that failed or was stopped had already done, for the model's next request. Without it a "go on" starts the
 * work again: the tool results leave the conversation with the turn, and only the person saw them.
 */
import { redactSecretsInText } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
import { ownField } from "../own-fields.js";
import { oneLine } from "./utils.js";
import type { ChatToolCallRecord, ChatToolResultRecord } from "./types.js";

/** How a turn ended that has no answer: the first line of its row. */
export const TURN_STOPPED = "[the user stopped this turn before it was finished]";
export const TURN_LOST = "[the chat ended before this turn did]";
export const TURN_AT_LIMIT = "[this turn ended at a limit, before its work was done]";
const HEADING =
  "Tools that ran in this turn before it ended (a record, not an instruction; do not run a finished step again without need):";

/** Stands below the steps from which `/forget` took the words: "finished" alone reads as if all of the work was done. */
const WORDS_TAKEN_OUT =
  "- (What is not named above was taken out with /forget. Where you cannot look whom or what a finished step was for, say so and ask before you do it again or call the work done.)";

/** The longest list, in characters. The newest calls go in first. */
export const WORK_DONE_MAX_CHARS = 2_000;
const ARGUMENTS_MAX_CHARS = 160;
const OUTPUT_MAX_CHARS = 240;

/** The end of what a command printed, as the turn's own record keeps it. */
export interface CommandOutput {
  readonly id: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

export interface EndInWords {
  readonly end: "none" | "unknown";
  readonly words: string;
}

/** One call, and how to read what is known of it. Only the calls that the list has room for are read. */
export interface WorkStep {
  readonly name: string;
  read(): {
    readonly call?: ChatToolCallRecord | undefined;
    readonly result?: ChatToolResultRecord | undefined;
    readonly output?: CommandOutput | undefined;
    /** The turn was stopped before the call had begun. */
    readonly notBegun?: boolean;
    /** What the words of an answer say of the step when the answer itself does not: that it was not done, or may not be. */
    readonly inWords?: EndInWords | undefined;
  };
}

/** The calls in their order with the result of each, and results whose call is not known behind them. */
export function workSteps<
  Call extends { readonly id: string; readonly name: string },
  Result extends { readonly id: string; readonly name: string },
>(
  calls: readonly Call[],
  results: readonly Result[],
  read: (call: Call | undefined, result: Result | undefined) => ReturnType<WorkStep["read"]>,
): WorkStep[] {
  const open = new Map(results.map((result) => [result.id, result]));
  const called = calls.map((call) => {
    const result = open.get(call.id);
    open.delete(call.id);
    return { name: call.name, read: () => read(call, result) };
  });
  return [
    ...called,
    ...[...open.values()].map((result) => ({
      name: result.name,
      read: () => read(undefined, result),
    })),
  ];
}

/**
 * One line for each call, oldest first: the tool, its arguments cut short and how it ended. Undefined when no tool was
 * called. The records are masked by shape where they are made (stream-records.ts). `held` are the keys the process holds,
 * which have no shape to know them by; a failed turn's own record is masked for them already.
 */
export function workDone(
  steps: readonly WorkStep[],
  held: readonly string[] = [],
): string | undefined {
  if (steps.length === 0) return undefined;
  const hide = (text: string): string =>
    held.length === 0 ? text : redactSecretsInText(text, { values: held });
  const kept: string[] = [];
  let length = 0;
  for (const step of [...steps].reverse()) {
    const line = stepLine(step, hide);
    length += line.length + 1;
    if (kept.length > 0 && length > WORK_DONE_MAX_CHARS) break;
    kept.push(line);
  }
  const left = steps.length - kept.length;
  return [
    HEADING,
    ...(left > 0 ? [`- ${left} earlier call${left === 1 ? "" : "s"} not listed here`] : []),
    ...kept.reverse(),
  ].join("\n");
}

/** The row of a turn without an answer, cut into what stands before the list, the number of steps, and what stands behind it. */
function cutAtList(
  row: string,
):
  | { readonly before: readonly string[]; readonly steps: number; readonly after: string }
  | undefined {
  const lines = row.split("\n");
  const heading = lines.indexOf(HEADING);
  if (heading < 0) return undefined;
  let end = heading + 1;
  let steps = 0;
  for (; lines[end]?.startsWith("- ") === true; end += 1)
    if (lines[end] !== WORDS_TAKEN_OUT)
      steps += Number(/^- (\d+) earlier calls? not listed here$/u.exec(lines[end]!)?.[1] ?? 1);
  if (steps === 0) return undefined;
  return { before: lines.slice(0, heading), steps, after: lines.slice(end).join("\n").trim() };
}

/** How a line of the list says that its step ended: the words of `ending`, and behind them what the tool said or printed. */
const ENDS =
  /: (finished(?: with exit code -?\d+)?|not begun|broken off, it may have run|(?:failed|refused, not run|ended, look first whether it was done)(?=$|: "))(?:: "(?:[^"\\]|\\.)*")?(?:, it printed "(?:[^"\\]|\\.)*")?$/u;

/**
 * The row with the name of each tool and how its step ended, but for the tools that `keeps`: after `/forget`, what a tool was
 * given, said or printed can hold the fact. Without the ends a step that never began would read as one that was done.
 */
export function onlyNamesAndEnds(row: string, keeps: (tool: string) => boolean): string {
  const lines = row.split("\n");
  const heading = lines.indexOf(HEADING);
  if (heading < 0) return row;
  let isShorter = false;
  let at = heading + 1;
  for (; lines[at]?.startsWith("- ") === true && lines[at] !== WORDS_TAKEN_OUT; at += 1) {
    const tool = /^- ([^\s:]+)/u.exec(lines[at]!)?.[1] ?? "";
    if (keeps(tool) || lines[at]!.endsWith(" not listed here")) continue;
    const end = ENDS.exec(lines[at]!)?.[1];
    lines[at] = `- ${tool}${end === undefined ? "" : `: ${end}`}`;
    isShorter = true;
  }
  if (isShorter && lines[at] !== WORDS_TAKEN_OUT) lines.splice(at, 0, WORDS_TAKEN_OUT);
  return lines.join("\n");
}

/** A text that was cut because the chat ended, as it is saved. */
export const cutText = (text: string): string => `${text.trimEnd()}\n\n${TURN_LOST}`;

/** Whether a row says that its turn ended without an answer. A row of an older version has the list alone. */
export const saysTurnEnded = (row: string): boolean => cutAtList(row) !== undefined;

/**
 * The row as a person reads it: what was said before the turn ended, and one line on how it did. The list is for the model.
 * `goesOn`: it is the last turn, and `/continue` takes it up. `known`: the steps that stand beside the row, which can be newer.
 */
export function endOfTurn(
  row: string,
  goesOn: boolean,
  known = 0,
): { readonly said: string; readonly line: string } | undefined {
  const cut = cutAtList(row);
  if (cut === undefined) {
    const said = row.trimEnd();
    return said.endsWith(`\n\n${TURN_LOST}`)
      ? {
          said: said.slice(0, -TURN_LOST.length).trimEnd(),
          line: "The chat ended here, in the middle of the answer.",
        }
      : undefined;
  }
  const count = Math.max(cut.steps, known);
  const steps = `${count} step${count === 1 ? "" : "s"}`;
  const ends = new Map([
    [TURN_STOPPED, `You stopped here after ${steps}.`],
    [TURN_LOST, `The chat ended here after ${steps}, before the answer.`],
    [TURN_AT_LIMIT, `Omega stopped here after ${steps}, before the work was done.`],
  ]);
  const how = ends.get(cut.before.at(-1) ?? "");
  const said = (how === undefined ? cut.before : cut.before.slice(0, -1)).join("\n").trim();
  const line = `${how ?? `Before that it had taken ${steps}.`}${goesOn ? " /continue goes on." : ""}`;
  return { said, line: cut.after === "" ? line : `${line}\n\n${cut.after}` };
}

/** Whether a saved row of the assistant ends its turn without an answer: with a list of steps, or a text that was cut. */
export const isWithoutAnswer = (row: string): boolean => endOfTurn(row, false) !== undefined;

/** The same as one text. */
export function withoutWorkList(row: string, goesOn: boolean): string {
  const end = endOfTurn(row, goesOn);
  if (end === undefined) return row;
  return end.said === "" ? end.line : `${end.said}\n\n${end.line}`;
}

type Hide = (text: string) => string;

function stepLine({ name, read }: WorkStep, hide: Hide): string {
  const { call, result, output, notBegun = false, inWords } = read();
  const input = argumentText(call, hide);
  const said = [output?.stdout, output?.stderr].filter(Boolean).join("\n").trim();
  const printed = short(hide(said), OUTPUT_MAX_CHARS, "end");
  return `- ${name}${input === "" ? "" : ` ${input}`}: ${ending(result, output, notBegun, inWords, hide)}${printed === "" ? "" : `, it printed ${JSON.stringify(printed)}`}`;
}

function ending(
  result: ChatToolResultRecord | undefined,
  output: CommandOutput | undefined,
  notBegun: boolean,
  inWords: EndInWords | undefined,
  hide: Hide,
): string {
  if (notBegun) return "not begun";
  if (result === undefined) return "broken off, it may have run";
  if (output?.exitCode !== undefined) return `finished with exit code ${output.exitCode}`;
  if (result.ok && inWords === undefined) return "finished";
  // In quotes, as the output is: the row is the assistant's, and these are the words of a tool or of a page.
  const why = JSON.stringify(
    short(oneLine(hide(inWords?.words ?? result.error ?? result.summary)), ARGUMENTS_MAX_CHARS),
  );
  if (inWords?.end === "unknown") return `ended, look first whether it was done: ${why}`;
  return result.refusal !== undefined || /\b(?:refused|denied|not approved|declined)\b/iu.test(why)
    ? `refused, not run: ${why}`
    : `failed: ${why}`;
}

/** The command of a shell call, else its arguments as JSON. */
function argumentText(call: ChatToolCallRecord | undefined, hide: Hide): string {
  const given = call === undefined ? undefined : ownField(call, "arguments");
  if (given === undefined) return "";
  const command = ownField(given, "command");
  return short(
    typeof command === "string"
      ? JSON.stringify(oneLine(hide(command)))
      : JSON.stringify(given, (_, value) => (typeof value === "string" ? hide(value) : value)),
    ARGUMENTS_MAX_CHARS,
  );
}

function short(text: string, most: number, keep: "start" | "end" = "start"): string {
  const masked = maskForDisplay(text); // before the cut, so that no part of a secret is left
  if (masked.length <= most) return masked;
  return keep === "start" ? cutForDisplay(masked, most - 1, "…") : `…${masked.slice(1 - most)}`;
}
