/**
 * What an `omega eval` or `omega simulate` result does not show, in words next to it: cases nothing judged, an
 * expectation the file format does not read, tools that were stand-ins, judge settings that were not used. A note never changes a score, the verdict or the exit code.
 */
import path from "node:path";
import type {
  EvalJudgeResult,
  EvalJudgeSpec,
  EvalSuite,
  ToolRegistry,
  ToolResult,
} from "@omega/core";
import { displayText } from "./display-cut.js";
import { ownField } from "./own-fields.js";

/** A suite's case or a scenario's turn, with any key the file carries. */
interface JudgedItem {
  readonly id: string;
  readonly judges?: readonly EvalJudgeSpec[];
}

/** Keys that other tools, or Omega's own code form of a suite, read as the expected answer. A file's reader ignores them. */
const UNREAD_EXPECTATIONS = [
  "expectedOutputContains",
  "expectedOutput",
  "expected",
  "reference",
  "referenceOutputs",
  "assert",
] as const;

/** The judge that says the same as an unread expectation, shown once in the note. */
const JUDGE_EXAMPLE = `"judges": [{ "kind": "output.contains", "params": { "text": "..." } }]`;

/** Notes on the cases of a suite, or the turns of a scenario, that no judge checks. */
export function unjudgedNotes(
  file: { readonly judges?: readonly EvalJudgeSpec[] },
  items: readonly JudgedItem[],
  noun: "case" | "turn",
): string[] {
  const suiteJudged = (ownField(file, "judges") ?? []).length > 0;
  const unjudged = suiteJudged
    ? []
    : items.filter((item) => (ownField(item, "judges") ?? []).length === 0);
  const notes: string[] = [];
  for (const key of UNREAD_EXPECTATIONS) {
    // `expectedOutputContains` can only mean a judge. The other names are also used for notes, so they are named only where no judge runs.
    const holders = (key === "expectedOutputContains" ? items : unjudged).filter((item) =>
      Object.hasOwn(item, key),
    );
    if (holders.length > 0)
      notes.push(
        `"${key}" is not read from a file (${named(holders, noun)}), so nothing compares the answer with it. Write it as a judge: ${JUDGE_EXAMPLE}`,
      );
  }
  if (unjudged.length > 0) {
    notes.push(
      `${unjudged.length} of ${items.length} ${noun}s ${unjudged.length === 1 ? "has" : "have"} no judge (${named(unjudged, noun)}): ${unjudged.length === 1 ? "it passes" : "they pass"} whatever the agent answers.`,
    );
  }
  return notes;
}

/** A result, or one of its conversation turns or repeated runs, with the tool calls of its run. */
interface RunResult {
  readonly output: { readonly toolResults: readonly ToolResult[] };
  readonly turnResults?: readonly RunResult[];
  readonly samples?: readonly RunResult[];
}

/** The note on the called tools that omega.capabilities.json declares without code: a stand-in answered, always with success. */
export function standInToolNotes(results: readonly RunResult[], tools: ToolRegistry): string[] {
  const called = new Set(results.flatMap(toolCalls).map((call) => call.name));
  const standIns = [...called].flatMap((name) => {
    const tool = tools.get(name);
    const metadata = tool === undefined ? undefined : ownField(tool, "annotations")?.metadata;
    if (metadata === undefined || ownField(metadata, "projectCapabilityStub") !== true) return [];
    return [
      {
        name,
        file: path.basename(String(ownField(metadata, "declaredIn") ?? "omega.capabilities.json")),
      },
    ];
  });
  if (standIns.length === 0) return [];
  const one = standIns.length === 1;
  return [
    `${one ? "Tool" : "Tools"} ${standIns.map((tool) => displayText(tool.name, { max: 80 })).join(", ")} ${one ? "is a stand-in" : "are stand-ins"}: ${standIns[0]!.file} declares ${one ? "it" : "them"} without code, so ${one ? "its" : "their"} calls always succeed and say nothing about the real ${one ? "tool" : "tools"}. To test your code, run the suite with app.evaluate.`,
  ];
}

function toolCalls(result: RunResult): readonly ToolResult[] {
  const parts = ownField(result, "samples") ?? ownField(result, "turnResults");
  return parts === undefined ? result.output.toolResults : parts.flatMap(toolCalls);
}

/** A case's result, or one of its conversation turns or repeated runs, with the judges that scored it. */
interface JudgedResult {
  readonly judgeResults: readonly EvalJudgeResult[];
  readonly turnResults?: readonly JudgedResult[];
  readonly samples?: readonly JudgedResult[];
}

/**
 * Notes on the model judges whose `model` did not grade, or whose `temperature` was not sent. `omega eval` has one model
 * route, the agent's: it grades with that route's model at the model's own temperature. `routeModel` is the name the route was given.
 * The model that graded is the endpoint's own word for it, so `keysToMask`, the keys the run sent, are masked in it before it is cut.
 */
export function modelJudgeNotes(
  suite: EvalSuite,
  results: readonly JudgedResult[],
  routeModel: string,
  keysToMask: readonly string[] = [],
): string[] {
  const notes = new Set<string>();
  for (const [index, item] of suite.cases.entries()) {
    const scored = judgeResults(results[index]);
    for (const judge of [
      ...(ownField(suite, "judges") ?? []),
      ...(ownField(item, "judges") ?? []),
    ]) {
      const id = judge.id ?? judge.kind,
        params = ownField(judge, "params") ?? {},
        named = ownField(params, "model"),
        temperature = ownField(params, "temperature");
      const graded = scored.flatMap((result) =>
        result.id === id && result.kind === judge.kind
          ? [String(ownField(ownField(result, "metadata") ?? {}, "model") ?? routeModel)]
          : [],
      )[0];
      if (graded === undefined || (judge.kind !== "model.judge" && judge.kind !== "model-judge"))
        continue;
      const shown = displayText(id, { max: 60 });
      if (
        typeof named === "string" &&
        ![graded, routeModel].some((model) => sameModel(model, named))
      ) {
        notes.add(
          `Judge ${shown} names the model ${displayText(named, { max: 80 })}, but ${displayText(graded, { max: 80, remembered: keysToMask.flatMap((key) => [key, key.trim()]) })} graded: omega eval grades with the model it runs the agent on. To grade with another model, run the suite from code with app.evaluate and its judgeProvider.`,
        );
      }
      if (typeof temperature === "number")
        notes.add(
          `Judge ${shown} sets temperature ${temperature}, which is not sent: the model grades at its own default.`,
        );
    }
  }
  return [...notes];
}

function judgeResults(result: JudgedResult | undefined): readonly EvalJudgeResult[] {
  if (result === undefined) return [];
  const parts = ownField(result, "samples") ?? ownField(result, "turnResults");
  return parts === undefined ? result.judgeResults : parts.flatMap(judgeResults);
}

/** Whether two names are one model: `gpt-4o`, `openai:gpt-4o` and the dated `gpt-4o-2024-08-06` are. */
function sameModel(one: string, other: string): boolean {
  const [a, b] = [one, other].map((name) =>
    name
      .trim()
      .toLowerCase()
      .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|latest)$/u, ""),
  ) as [string, string];
  const vendorBefore = (long: string, short: string) =>
    long.endsWith(`:${short}`) || long.endsWith(`/${short}`);
  return a === b || vendorBefore(a, b) || vendorBefore(b, a);
}

/** `case a`, `cases a, b`, or the first five ids and how many more. */
function named(items: readonly { readonly id: string }[], noun: string): string {
  const shown = items
    .slice(0, 5)
    .map((item) => displayText(item.id, { max: 60 }))
    .join(", ");
  return `${noun}${items.length === 1 ? "" : "s"} ${shown}${items.length > 5 ? ` and ${items.length - 5} more` : ""}`;
}

/** The notes as standard error lines, after the text result. With `--json` they are its `warnings` instead. */
export function writeEvalNotes(notes: readonly string[]): void {
  for (const note of notes) process.stderr.write(`Warning: ${note}\n`);
}
