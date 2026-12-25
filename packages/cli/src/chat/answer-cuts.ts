import type { ModelStreamEvent, RunOutput } from "@omega/core";
import { maskCutAnswer } from "../environment-variable-name.js";
import { isAnswerWrittenAgain } from "./reply-stream.js";
import { contentToText } from "./utils.js";

interface ModelCall {
  readonly runId?: string;
  readonly turn?: number;
}

/** Where the output limit cut the answers of a turn, to hide known values there in every text that holds one of them. */
export interface AnswerCuts {
  /** `call` says which model call the event comes from. Its number counts in its run only: a second request for the answer begins at 0 again. */
  observe(event: ModelStreamEvent, call?: ModelCall): void;
  /** `text` with known values hidden at each cut in it, and at its end with `endsCut`. A text without a cut comes back as it is. */
  masked(text: string, endsCut?: boolean): string;
}

/** The text one model call gave to an answer. */
interface Part {
  readonly call: ModelCall;
  text: string;
  whole: boolean;
  calledTool: boolean;
}

/** The places where a new part goes on with the text before it. A part of blanks only divides no word, so it has none. */
function cutsOf(parts: readonly Part[]): number[] {
  const cuts = new Set<number>();
  let before = "";
  for (const part of parts) {
    if (before.trim() !== "") cuts.add(before.length);
    before += part.text;
  }
  return [...cuts];
}

/** How much of the text before a cut is looked for in a text that was changed before it. */
const COMPARED = 60;
/** A shorter text can stand in an answer more than once. */
const LEAST_COMPARED = 40;

/** The place of `cut` in a `text` that does not follow the answers from their beginning. */
function foundAgain(text: string, answer: string, cut: number): number | undefined {
  const before = answer.slice(Math.max(0, cut - COMPARED), cut);
  const at = before.trim().length < LEAST_COMPARED ? -1 : text.lastIndexOf(before);
  return at < 0 ? undefined : at + before.length;
}

const same = (one: ModelCall, other: ModelCall): boolean =>
  one.runId === other.runId && one.turn === other.turn;
const isLater = (one: ModelCall, other: ModelCall): boolean =>
  one.runId !== other.runId ||
  (one.turn !== undefined && other.turn !== undefined && one.turn > other.turn);

const pastBlank = (text: string, from: number): number => {
  let at = from;
  while (at < text.length && text.charAt(at).trim() === "") at += 1;
  return at;
};

export function answerCuts(): AnswerCuts {
  /** The answers of the turn, each in the parts it came in. */
  const answers: Part[][] = [];
  const begin = (call: ModelCall): Part => {
    const last = answers.at(-1)?.at(-1);
    const part: Part = { call, text: "", whole: false, calledTool: false };
    // Inside a run, a reply that calls no tool and is followed by another one was cut there.
    const goesOn =
      last !== undefined &&
      last.call.runId === call.runId &&
      isLater(call, last.call) &&
      !last.calledTool;
    if (goesOn) answers.at(-1)?.push(part);
    else answers.push([part]);
    return part;
  };
  const current = (call: ModelCall): Part => {
    const last = answers.at(-1)?.at(-1);
    return last === undefined || last.whole || !same(last.call, call) ? begin(call) : last;
  };
  const withdraw = (call: ModelCall): void => {
    const parts = answers.at(-1);
    const last = parts?.at(-1);
    // A request that was refused before any text came is a call of its own: the cut before it stays.
    if (last !== undefined && isLater(call, last.call)) begin(call);
    for (const part of parts ?? [])
      if (same(part.call, call)) Object.assign(part, { text: "", whole: false, calledTool: false });
  };
  /** Follows the answers from number `first` on through `text`: how far they reach, and the cuts on the way. */
  const follow = (text: string, first: number): { read: number; cuts: number[] } => {
    const cuts: number[] = [];
    let read = 0;
    for (const parts of answers.slice(first)) {
      const answer = parts.map((part) => part.text).join("");
      if (answer.trim() === "") continue;
      const from = pastBlank(text, read);
      const lead = pastBlank(answer, 0);
      const places = cutsOf(parts);
      // Where it ends otherwise, the text can still hold it up to one of its cuts.
      const end = [answer.trimEnd().length, ...places.reverse()].find((to) =>
        text.startsWith(answer.slice(lead, to).trimEnd(), from),
      );
      if (end === undefined) break;
      read = from + answer.slice(lead, end).trimEnd().length;
      for (const cut of places) if (cut <= end) cuts.push(Math.min(from + cut - lead, read));
      if (end < answer.trimEnd().length) break;
    }
    return { read, cuts };
  };
  return {
    observe(event, call = {}) {
      if (isAnswerWrittenAgain(event)) {
        for (const part of answers.at(-1)?.slice(0, -1) ?? []) part.text = "";
      } else if (event.kind === "model.stream.retracted") {
        withdraw(call);
      } else if (event.kind === "model.stream.delta") {
        const part = current(call);
        if (event.content !== undefined) part.text += contentToText(event.content);
      } else if (event.kind === "model.stream.tool_call") {
        current(call).calledTool = true;
      } else if (event.kind === "model.stream.completed") {
        const part = current(call);
        const content = event.response?.content;
        if (content !== undefined && content.length > 0) part.text = contentToText(content);
        part.calledTool ||= (event.response?.toolCalls?.length ?? 0) > 0;
        part.whole = true;
      }
    },
    masked(text, endsCut = false) {
      const cuts = new Set(endsCut ? [text.length] : []);
      if (answers.some((parts) => parts.length > 1)) {
        let best = { read: 0, cuts: [] as number[] };
        for (let first = answers.length - 1; first >= 0; first -= 1) {
          const found = follow(text, first);
          if (found.read > best.read) best = found;
        }
        for (const cut of best.cuts) cuts.add(cut);
        for (const parts of answers) {
          const answer = parts.map((part) => part.text).join("");
          for (const cut of cutsOf(parts)) {
            const at = foundAgain(text, answer, cut);
            if (at !== undefined) cuts.add(at);
          }
        }
      }
      return cuts.size === 0 ? text : maskCutAnswer(text, [...cuts]);
    },
  };
}

type Content = RunOutput["content"];

function maskedContent(content: Content, cuts: AnswerCuts, endsCut: boolean): Content {
  if (typeof content === "string") return cuts.masked(content, endsCut);
  const last = content.map((part) => part.type).lastIndexOf("text");
  return content.map((part, index) =>
    part.type === "text"
      ? { ...part, text: cuts.masked(part.text, endsCut && index === last) }
      : part,
  );
}

/** The run's output with known values hidden at the cuts of its answer, there and in the message that holds it. */
export function withCutAnswerMasked(output: RunOutput, cuts: AnswerCuts): RunOutput {
  const answer = JSON.stringify(output.content);
  const content = maskedContent(output.content, cuts, output.outputTruncation !== undefined);
  if (JSON.stringify(content) === answer) return output;
  return {
    ...output,
    content,
    messages: output.messages.map((message) =>
      message.role === "assistant" && JSON.stringify(message.content) === answer
        ? { ...message, content }
        : message,
    ),
  };
}
