/** A step of the agent as the row that is kept of it (step-source.ts), and that row as a card for the reader of the whole chat. */
import { screenFailure } from "./plain-screen.js";
import { shorterReason } from "./turn-error-copy.js";
import type { StepRow } from "./step-source.js";
import {
  STEP_WORDS,
  besideWords,
  endedWord,
  fit,
  isBareFailure,
  lastLines,
  plainOutput,
  plural,
  stepAbout,
  stepEnd,
  stepKind,
  stepTime,
  type StepEnd,
  type StepKind,
} from "./step-words.js";
import { isOmegaWireEnvelope, toolCardBody } from "./tool-card-body.js";
import type { TuiMessage, TuiTool } from "./types.js";

/** A command longer than this is cut, also in the list. */
const ABOUT_CHARS = 2_000;

export interface StepPlace {
  readonly seq: number;
  readonly n: number;
  readonly run: number;
  readonly at: number;
  /** `/verbose` is on: the chat holds the step as a row too. */
  readonly drawn: boolean;
}

export function runningRow(tool: TuiTool, place: StepPlace): StepRow {
  const { drawn, ...rest } = place;
  const about = stepAbout(tool);
  const [word, what] = besideWords(about, true) ?? [STEP_WORDS[stepKind(tool)].now, about];
  return {
    ...rest,
    word,
    what: fit(what, ABOUT_CHARS),
    state: "running",
    right: [],
    tail: [],
    tool: tool.name,
    ...(drawn ? { drawn: true as const } : {}),
  };
}

export interface FinishedStep {
  readonly row: StepRow;
  readonly kind: StepKind;
  readonly end: StepEnd;
  /** What the step worked on. The row can name it in other words. */
  readonly about: string;
}

/** `wasRunning`: false for a call that was only waiting for its turn when the work was stopped. */
export function finishedRow(
  tool: TuiTool,
  started: StepRow,
  options: {
    readonly wasRunning: boolean;
    readonly drawn: boolean;
    readonly now: number;
    readonly readOutput: (file: string) => string | undefined;
  },
): FinishedStep {
  const kind = stepKind(tool);
  const read = stepEnd(tool, options.readOutput);
  const end: StepEnd =
    read.state === "cut" && !options.wasRunning
      ? { ...read, state: "notRun", result: "stopped before it began" }
      : read;
  const elapsedMs = tool.elapsedMs ?? (options.wasRunning ? options.now - started.at : undefined);
  const about = stepAbout(tool);
  const hasEnded = end.state !== "notRun" && end.state !== "cut";
  const [word, what] = (hasEnded ? besideWords(about, end.state === "failed") : undefined) ?? [
    endedWord(kind, end.state),
    about,
  ];
  const detachStepString = (value: string): string =>
    value.length === 0 ? "" : Buffer.from(value, "utf16le").toString("utf16le");
  const output = tool.printed ?? (isBareFailure(tool) ? end.tail.join("\n") : outputText(tool));
  const ownedAbout = detachStepString(fit(about, ABOUT_CHARS));
  const ownedWhat = detachStepString(fit(what, ABOUT_CHARS));
  const ownedTail = (tool.printed === undefined ? end.tail : lastLines(tool.printed, 3)).map(
    detachStepString,
  );
  return {
    kind,
    end,
    about: ownedAbout,
    row: {
      ...started,
      word,
      what: ownedWhat,
      state: end.state,
      right: rightWords(end, elapsedMs),
      tail: ownedTail,
      ...(options.drawn ? { drawn: true as const } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(tool.summary !== undefined ? { summary: detachStepString(tool.summary) } : {}),
      ...(tool.outputPath !== undefined ? { outputPath: tool.outputPath } : {}),
      ...(output !== "" ? { output } : {}),
      ...(tool.facts !== undefined ? { facts: tool.facts } : {}),
    },
  };
}

/** The right edge of a step in the list, the longest form first: "failed · 212 lines · 6.1s". */
function rightWords(end: StepEnd, elapsedMs: number | undefined): readonly string[] {
  const took = elapsedMs === undefined || end.lines === undefined ? undefined : stepTime(elapsedMs);
  if (end.state === "notRun" && end.result !== "")
    return [end.result, shorterReason(end.result)].filter((form) => form !== undefined);
  const failed =
    end.state === "failed" ? "failed" : end.state === "unclear" ? end.result : undefined;
  const lines = end.lines === undefined || end.lines === 0 ? undefined : plural(end.lines, "line");
  const what = lines ?? (failed !== undefined || end.result === "" ? undefined : end.result);
  const forms = [[failed, what, took], [failed, what], [failed ?? what]].map((parts) =>
    parts.filter((part) => part !== undefined).join(" · "),
  );
  return [...new Set(forms)].filter((form) => form !== "");
}

/** The text a card stands for: what the call printed, never the wire format around it. */
function outputText(tool: TuiTool): string {
  const output = tool.output ?? "";
  const body = plainOutput(
    tool.raw === undefined || isOmegaWireEnvelope(output)
      ? toolCardBody(output, tool.summary).text
      : output,
  );
  return tool.state === "failed" && /\[TUI-[A-Z]+-\d{3}\]/u.test(body) ? screenFailure(body) : body;
}

export function stepCard(row: StepRow, output: string | undefined): TuiMessage | undefined {
  if (row.tool === undefined || row.state === "running" || row.state === "text") return undefined;
  return {
    id: `step-${row.seq}`,
    role: "tool",
    text: row.what,
    tool: {
      name: row.tool,
      state: row.state === "ok" ? "ok" : "failed",
      detail: row.what,
      ...(output !== undefined ? { output } : {}),
      ...(row.outputPath !== undefined ? { outputPath: row.outputPath } : {}),
      ...(row.summary !== undefined ? { summary: row.summary } : {}),
      ...(row.elapsedMs !== undefined ? { elapsedMs: row.elapsedMs } : {}),
    },
  };
}
