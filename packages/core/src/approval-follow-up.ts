/**
 * WHAT THE MODEL HEARS AFTER A PERSON ANSWERED OR CHANGED A CALL. A model reads a tool result as data: told in it "It is
 * Room 7", it asks for the old value again. So behind the turn's tool results stands a message in the user's place:
 *
 * - the words a person typed as an answer, alone. A mark in front of them, such as "[from a reviewer]", makes a model take
 *   them for a remark and ask for the old value again (measured: 6 of 10 chats and fewer followed them, without it all).
 *   So the call's result, right before them, says that nothing ran and whether a reviewer or the user answered. It never
 *   says who: an id is often an address, and all this goes to the model's provider. Who it was stands in the metadata;
 * - for a call a person changed, Omega's own note about what ran. It says that nobody typed it, and carries the mark of
 *   the runtime's own messages (`runtimeContinuation`), so that no reader takes it for the person's words.
 *
 * Neither message is ever the request a run works on, nor a yes for another call: `approvalFollowUpsOf` finds them in a
 * transcript, for every reader of user messages. It knows them by their metadata and, where a store kept only role and
 * content, the answer by the call's result right before it, which holds the same words, and the note by its text.
 *
 * Internal: not exported from the package index.
 */

import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue, Message, ToolCall, ToolResult } from "./types.js";

/** The reviewer a managed host names when it was not told who decided: not a person. */
export const UNNAMED_REVIEWER = "managed-agent";
/** The `runtimeContinuation` of Omega's note about a changed call. */
export const APPROVAL_CHANGE_CONTINUATION = "approval_change";

const ANSWER_NOTE = "This call did not run. The person's words follow as a message.";
const REVIEWER_ANSWER_NOTE =
  "This call did not run. A reviewer, not the user, answered it; the words follow as a message.";
const CHANGE_MARK = "[Omega's note, typed by nobody]";
const MAX_SHOWN_ARGUMENTS = 2_000;

/** What the model reads as the result of a call a person answered in words: that nothing ran, whose words they are, and them. */
export function answeredCallMessage(
  payload: JsonValue,
  metadata: JsonObject | undefined,
  userId: string | undefined,
): JsonValue {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    typeof payload.response !== "string"
  )
    return payload;
  const { response, ...rest } = payload;
  const note = deciderOf(metadata, userId).another ? REVIEWER_ANSWER_NOTE : ANSWER_NOTE;
  return { ...rest, ran: false, note, response };
}

/**
 * The message that follows the turn's tool results for this call, or `undefined` for a call nobody answered in words or
 * changed. `answer` is the result as the model reads it, and only the runtime's own word that a reviewer answered brings it
 * here: a mark in a result's metadata does not, because its words would get the user's place. `ran` is the call that ran.
 * Both come with secrets masked.
 */
export function approvalFollowUp(
  result: ToolResult,
  answer: JsonValue | undefined,
  ran: ToolCall | undefined,
  userId: string | undefined,
): Message | undefined {
  if (result.metadata === undefined) return undefined;
  const held = ownField(result.metadata, "approval");
  const approval =
    typeof held === "object" && held !== null && !Array.isArray(held) ? (held as JsonObject) : {};
  const { another, who } = deciderOf(result.metadata, userId);
  if (answer !== undefined) {
    const response =
      typeof answer === "object" && answer !== null && !Array.isArray(answer)
        ? answer.response
        : undefined;
    if (typeof response !== "string") return undefined; // a structured answer stands in the tool's place; nobody typed a wish
    return {
      role: "user",
      content: response,
      metadata: {
        omegaApproval: {
          decision: "answered",
          callId: result.id,
          ...(another ? { fromAnother: true } : {}),
          ...who,
        },
      },
    };
  }
  const keys = ownField(approval, "changedArgumentKeys");
  // A guardrail's change names no key, and a wrapper can answer a changed call itself: no person changed what ran.
  if (
    ran === undefined ||
    !Array.isArray(keys) ||
    keys.length === 0 ||
    ownField(result.metadata, "toolExecuted") === false
  )
    return undefined;
  const shown = JSON.stringify(ran.arguments);
  const what = typeof ran.arguments.command === "string" ? "command" : "call";
  return {
    role: "user",
    content: `${CHANGE_MARK} ${another ? "A reviewer" : "The person"} changed the ${what} before allowing it. What ran: ${ran.name} ${
      shown.length <= MAX_SHOWN_ARGUMENTS
        ? shown
        : `with other values for ${keys.join(", ")}, as the result above says`
    }. They want this instead of the ${what} you asked for, also where your task named the other one. Go on from its result, and say in your answer what was changed.`,
    metadata: {
      runtimeContinuation: APPROVAL_CHANGE_CONTINUATION,
      omegaApproval: { decision: "changed", callId: result.id, ...who },
    },
  };
}

/** What a message behind a turn's results says about one call: a person's answer to its approval, or Omega's note. */
export interface ApprovalFollowUp {
  readonly decision: "answered" | "changed";
  readonly callId?: string;
  /** Somebody else than the run's user answered: these are not the user's words. */
  readonly another: boolean;
}

/** The answers to approvals and Omega's notes in a transcript, by message. Every other user message is not in it. */
export function approvalFollowUpsOf(
  messages: readonly Message[],
): ReadonlyMap<Message, ApprovalFollowUp> {
  const found = new Map<Message, ApprovalFollowUp>();
  let answered: { readonly words: string; readonly followUp: ApprovalFollowUp }[] = [];
  for (const message of messages) {
    if (message.role === "assistant") answered = [];
    else if (message.role === "tool") answered.push(...answeredCall(message));
    else if (message.role === "user") {
      const at = answered.findIndex(({ words }) => words === textOf(message.content));
      const followUp = markedFollowUp(message) ?? answered[at]?.followUp;
      if (followUp !== undefined) found.set(message, followUp);
      if (at >= 0) answered.splice(at, 1);
    }
  }
  return found;
}

/** Whether a message is an approval's answer that somebody else than the run's user gave: not the user's word. */
export function isApprovalAnswerByAnother(message: Message): boolean {
  return markedFollowUp(message)?.another === true;
}

/** What the message itself says: its metadata, or the text of Omega's note. */
function markedFollowUp(message: Message): ApprovalFollowUp | undefined {
  const mark =
    message.metadata === undefined ? undefined : ownField(message.metadata, "omegaApproval");
  if (typeof mark === "object" && mark !== null) {
    const callId = ownField(mark, "callId");
    return {
      decision: ownField(mark, "decision") === "changed" ? "changed" : "answered",
      ...(typeof callId === "string" ? { callId } : {}),
      another: ownField(mark, "fromAnother") === true,
    };
  }
  return textOf(message.content).startsWith(`${CHANGE_MARK} `)
    ? { decision: "changed", another: false }
    : undefined;
}

/** The words in the result of a call that a person answered ({@link answeredCallMessage}); none for any other result. */
function answeredCall(
  message: Message,
): readonly { readonly words: string; readonly followUp: ApprovalFollowUp }[] {
  const text = textOf(message.content);
  if (!text.startsWith('{"approval":"responded"')) return [];
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    return [];
  }
  const words = ownField(result, "response");
  if (typeof words !== "string") return [];
  const callId = message.toolCallId;
  const another = ownField(result, "note") === REVIEWER_ANSWER_NOTE;
  return [
    {
      words,
      followUp: { decision: "answered", ...(callId === undefined ? {} : { callId }), another },
    },
  ];
}

/** Who decided, from the decision the runtime recorded, and whether that was somebody else than the run's user. */
function deciderOf(
  metadata: JsonObject | undefined,
  userId: string | undefined,
): { readonly another: boolean; readonly who: { readonly reviewerId?: string } } {
  const approval = metadata === undefined ? undefined : ownField(metadata, "approval");
  const reviewerId =
    typeof approval === "object" && approval !== null
      ? ownField(approval, "reviewerId")
      : undefined;
  if (typeof reviewerId !== "string" || reviewerId.trim() === "" || reviewerId === UNNAMED_REVIEWER)
    return { another: false, who: {} };
  // Somebody else only when both are known: a host that names no user of the run cannot tell them apart.
  return { another: userId !== undefined && reviewerId !== userId, who: { reviewerId } };
}

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  const part = content[0];
  return part !== undefined && part.type === "text" ? part.text : "";
}
