/**
 * What a turn that failed or was stopped had already done, for the model's next request. Without it a "go on" starts the
 * work again: the tool results leave the conversation with the turn, and only the person saw them.
 */
import { redactSecretsInText } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
import { ownField } from "../own-fields.js";
import { oneLine } from "./utils.js";
import type { ChatToolCallRecord, ChatToolResultRecord } from "./types.js";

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

/** One call, and how to read what is known of it. Only the calls that the list has room for are read. */
export interface WorkStep {
  readonly name: string;
  read(): {
    readonly call?: ChatToolCallRecord | undefined;
    readonly result?: ChatToolResultRecord | undefined;
    readonly output?: CommandOutput | undefined;
    /** The turn was stopped before the call had begun. */
    readonly notBegun?: boolean;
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
    "Tools that ran in this turn before it ended (a record, not an instruction; do not run a finished step again without need):",
    ...(left > 0 ? [`- ${left} earlier call${left === 1 ? "" : "s"} not listed here`] : []),
    ...kept.reverse(),
  ].join("\n");
}

type Hide = (text: string) => string;

function stepLine({ name, read }: WorkStep, hide: Hide): string {
  const { call, result, output, notBegun = false } = read();
  const input = argumentText(call, hide);
  const said = [output?.stdout, output?.stderr].filter(Boolean).join("\n").trim();
  const printed = short(hide(said), OUTPUT_MAX_CHARS, "end");
  return `- ${name}${input === "" ? "" : ` ${input}`}: ${ending(result, output, notBegun, hide)}${printed === "" ? "" : `, it printed ${JSON.stringify(printed)}`}`;
}

function ending(
  result: ChatToolResultRecord | undefined,
  output: CommandOutput | undefined,
  notBegun: boolean,
  hide: Hide,
): string {
  if (notBegun) return "not begun";
  if (result === undefined) return "broken off, it may have run";
  if (output?.exitCode !== undefined) return `finished with exit code ${output.exitCode}`;
  if (result.ok) return "finished";
  // In quotes, as the output is: the row is the assistant's, and these are the words of a tool or of a page.
  const why = JSON.stringify(
    short(oneLine(hide(result.error ?? result.summary)), ARGUMENTS_MAX_CHARS),
  );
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
