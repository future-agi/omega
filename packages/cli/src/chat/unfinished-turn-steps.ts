import { finishedCallsText, type JsonObject, type Message, type ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";

/**
 * The steps of a turn that was stopped or failed, as a note to the model in the chat's history.
 *
 * The history keeps a turn as its question and its text, without its tool calls. After a turn that ended by itself the
 * answer says what was done. A stopped or failed turn has no such answer, so on "go on" the model did its finished
 * steps again: mails it had sent went out a second time.
 *
 * In the history the note is a row of its own, so that the chat's commands can keep it and a resumed session does not
 * show it. In a request it is said by the assistant ({@link withNotesInPlace}): a server may insist that user and assistant
 * take turns.
 */
const HEADER = "[unfinished turn]";
/** Longest list of steps, in characters: about 2,000 tokens. */
const MAX_LIST_CHARS = 8_000;
const SYNTHETIC = { omegaSyntheticTurn: "steering" } as const;
const STOPPED = "This turn stopped before it was finished.";
/** Marks the answer that holds a note's list (`UNFINISHED_TURN_METADATA_KEY`, core's finished-calls.ts). */
const STEPS_KEY = "omegaUnfinishedTurnSteps";

type ChatStepResult = Pick<ToolResult, "id" | "ok" | "content" | "error" | "metadata">;

/** The calls of the turn as the chat recorded them, in order; a call with no result may have been done. */
export function unfinishedTurnSteps(
  calls: readonly { readonly id: string; readonly name: string; readonly arguments?: JsonObject }[],
  results: readonly ChatStepResult[],
): Message[] {
  const open = [...results];
  const messages = calls.flatMap((call): Message[] => {
    const at = open.findIndex((result) => result.id === call.id);
    const result = at < 0 ? undefined : open.splice(at, 1)[0];
    const asked: Message = {
      role: "assistant",
      content: "",
      toolCalls: [{ id: call.id, name: call.name, arguments: ownField(call, "arguments") ?? {} }],
    };
    return result === undefined
      ? [asked]
      : [asked, { role: "tool", name: call.name, toolCallId: call.id, content: contentOf(result) }];
  });
  const list = finishedCallsText(messages, MAX_LIST_CHARS);
  if (list === undefined) return [];
  return [
    {
      role: "user",
      content: `${HEADER}\n${STOPPED}\n\n${list}`,
      metadata: SYNTHETIC,
    },
  ];
}

/** Whether a history row is such a note. A step that replaces the turns around it keeps the note. */
export function isUnfinishedTurnNote(message: Message): boolean {
  return (
    message.role === "user" &&
    typeof message.content === "string" &&
    message.content.startsWith(`${HEADER}\n`)
  );
}

const REPLACED = "replaced-turn";

/** The note as `/retry --replace` keeps it: its question runs again behind it, so it alone stands for the stopped turn. */
export const asReplacedTurn = (note: Message): Message => ({
  ...note,
  metadata: { ...note.metadata, omegaSyntheticTurn: REPLACED },
});

/** Whether `/rewind` takes a turn away from this row on: a question, or such a note. */
export const beginsRewindTurn = (row: Message | undefined): boolean =>
  row?.role === "user" &&
  (!isUnfinishedTurnNote(row) ||
    (row.metadata !== undefined && ownField(row.metadata, "omegaSyntheticTurn") === REPLACED));

/** The chat's own row behind an answer that was cut off, by the user or by a failure. */
export const isCutOffRow = (message: Message | undefined): boolean =>
  message?.role === "system" &&
  typeof message.content === "string" &&
  message.content.startsWith("[the assistant reply above was cut off");

/** The history as a request holds it: each note at the end of the answer before it, or as the answer where a turn has none. */
export function withNotesInPlace(history: readonly Message[]): Message[] {
  const rows: Message[] = [];
  let answer: Message | undefined;
  let notes: Message[] = [];
  for (const message of history) {
    if (!isUnfinishedTurnNote(message)) {
      rows.push(message);
      answer = undefined;
      notes = [];
      continue;
    }
    if (answer === undefined) {
      // The note says itself that the turn stopped, so the row that says so of the answer is not sent beside it.
      if (isCutOffRow(rows.at(-1)) && rows.at(-2)?.role === "assistant") rows.pop();
      const before = rows.at(-1);
      // A conversation begins with the user, also where the question before the note is gone. The row is not a request
      // of the user, so it does not become the goal of the conversation.
      if (before === undefined) rows.push({ role: "user", content: HEADER, metadata: SYNTHETIC });
      if (before?.role !== "assistant") rows.push({ role: "assistant", content: "" });
      answer = rows.at(-1)!;
    }
    notes.push(message);
    const note = noteOf(notes);
    const { content } = answer;
    rows[rows.length - 1] = {
      ...answer,
      content:
        typeof content !== "string"
          ? [...content, { type: "text", text: note }]
          : content === ""
            ? note
            : `${content}\n\n${note}`,
      metadata: { ...answer.metadata, [STEPS_KEY]: true },
    };
  }
  return rows;
}

/** One note for the notes that stand together, with one list, which core reads back when it folds or drops the answer. */
function noteOf(notes: readonly Message[]): string {
  const all = notes.map(({ content }) => content as string);
  if (all.length === 1) return all[0]!;
  const list = finishedCallsText(
    all.map((content) => ({ role: "assistant", content, metadata: { [STEPS_KEY]: true } })),
    MAX_LIST_CHARS,
  );
  return list === undefined ? all.join("\n\n") : `${HEADER}\n${STOPPED}\n\n${list}`;
}

/** A failed call whose content does not say so is recorded as failed: it is not a finished step. */
function contentOf(result: ChatStepResult): string {
  const { ok, content, error, metadata } = result;
  if (ok) return JSON.stringify(content ?? "");
  const said = content !== null && typeof content === "object" && !Array.isArray(content);
  const failure = { error: error ?? String(content ?? "failed") };
  // A call that ran out of time may have been done.
  const timedOut = metadata !== undefined && ownField(metadata, "timedOut") === true;
  return JSON.stringify({
    ...failure,
    ...(said ? content : {}),
    ...(timedOut ? { timedOut } : {}),
    ok: false,
  });
}
