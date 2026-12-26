// Answering several waits of one checkpoint together: the pure part, one concern. Which waits go together, what each
// row starts with, and what each row's answer is (or why it cannot be sent yet). The server checks every answer again
// and refuses the whole batch if one fails; these checks say it first, on the row that needs work.

import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { draftValue, emptyDraft, formValue, valueProblems, type Draft } from "../input/form-value.js";
import { pointerOfPath } from "./decision-words.js";
import { answerFormOf, answerFromRawText, uncheckedAnswerKeywordOf, uncheckedSchemaWords } from "./answer-schema.js";
import type { Json } from "../state/json-patch.js";

/** The most waits one resume answers (the protocol's resume map holds at most this many interrupt ids). */
export const ANSWER_ALL_MAX = 256;

/**
 * The waits Answer all decides, in the order they wait: those of the first wait's run at its waiting checkpoint (the server
 * refuses a batch across runs or checkpoints). Approvals, breakpoints and tool calls stay per item.
 */
export function answerable(pending: readonly StudioInterrupt[]): readonly StudioInterrupt[] {
  const waits = pending.filter((item) => item.status === "pending" && item.resolution === null && item.kind === "wait");
  const first = waits[0];
  return first === undefined ? [] : waits.filter((item) => item.runId === first.runId && item.checkpointId === first.checkpointId);
}

/** What one row holds while it is edited: the form's draft or the JSON as typed, whichever mode it is in. */
export interface AnswerEntry {
  readonly mode: "form" | "raw";
  readonly draft: Draft;
  readonly text: string;
}

/**
 * A row's start: the schema's form with its declared defaults (JSON of the same beside it), else an empty JSON object; for a
 * graph's question an empty box, so that an answer nobody typed is not sent.
 */
export function entryOf(interrupt: StudioInterrupt, langGraph = false): AnswerEntry {
  const form = answerFormOf(interrupt);
  if (form?.ok !== true) return { mode: "raw", draft: null, text: langGraph ? "" : "{}" };
  const draft = emptyDraft(form.field);
  return { mode: "form", draft, text: JSON.stringify(draftValue(form.field, draft), null, 2) };
}

/** The answer a row stands for. `blocking` problems stop the send; the rest are guidance (a graph checks its own waits). */
export interface RowAnswer {
  readonly value: Json | undefined;
  /** By field pointer (`` for the answer itself). */
  readonly problems: ReadonlyMap<string, string>;
  readonly blocking: boolean;
}

const none: ReadonlyMap<string, string> = new Map();

/** `langGraph`: the graph checks the answer (retryably), so the form's checks are guidance and only null is refused. */
export function answerOf(interrupt: StudioInterrupt, entry: AnswerEntry, langGraph: boolean): RowAnswer {
  const form = answerFormOf(interrupt);
  const field = form?.ok === true ? form.field : undefined;
  const unchecked = langGraph ? undefined : uncheckedAnswerKeywordOf(interrupt);
  if (unchecked !== undefined) return { value: undefined, problems: new Map([["", uncheckedSchemaWords(unchecked)]]), blocking: true };
  if (entry.mode === "form" && field !== undefined) {
    const result = formValue(field, entry.draft);
    if (result.ok) return { value: result.value, problems: none, blocking: false };
    const problems = new Map(result.problems.map((problem) => [problem.path, problem.message] as const));
    return langGraph ? { value: draftValue(field, entry.draft), problems, blocking: false } : { value: undefined, problems, blocking: true };
  }
  let value: Json;
  if (langGraph) {
    // As in the box of one question: text that is no JSON is the answer itself.
    const read = answerFromRawText(entry.text);
    if (!read.ok) return { value: undefined, problems: new Map([["", read.message]]), blocking: true };
    value = read.value as Json;
  } else try { value = JSON.parse(entry.text) as Json; } catch { return { value: undefined, problems: new Map([["", "The answer is not valid JSON."]]), blocking: true }; }
  if (langGraph && value === null) {
    return { value: undefined, problems: new Map([["", "The answer is null: LangGraph cannot resume an interrupt with null."]]), blocking: true };
  }
  if (!langGraph && field !== undefined) {
    const problems = valueProblems(field, value);
    if (problems.length > 0) return { value: undefined, problems: new Map(problems.map((problem) => [pointerOfPath(problem.path), problem.message] as const)), blocking: true };
  }
  return { value, problems: none, blocking: false };
}
