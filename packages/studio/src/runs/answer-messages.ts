// A message of an outside protocol (A2A) that answers a run's question names itself, and its name is kept with the answer in the
// run. The same message once more, after a restart or on another server with the same runs, must not answer the question after it.
import type { JsonObject } from "@omega/core";
import { StudioProtocolError, type StudioResumeRequest } from "@omega/studio-protocol";
import { ownField } from "../own-fields.js";

/** The run metadata that keeps them, and the resume metadata that sends one: the message's own hash, and a hash of what it said. */
export const STUDIO_ANSWER_MESSAGES = "studioAnswerMessages";

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function messagesOf(metadata: unknown): object {
  const kept = isObject(metadata) ? ownField(metadata, STUDIO_ANSWER_MESSAGES) : undefined;
  return isObject(kept) ? kept : {};
}

/** Refuses (409, `message_already_answered`) a resume by a message that has answered this run; `sameAnswer` says whether it said the same. */
export function refuseRepeatedMessage(
  kept: JsonObject | undefined,
  request: StudioResumeRequest,
): void {
  const before = messagesOf(kept);
  for (const [message, said] of Object.entries(messagesOf(ownField(request, "metadata")))) {
    if (!Object.hasOwn(before, message)) continue;
    throw new StudioProtocolError(
      "invalid_run",
      "This message has answered this run already. Nothing ran.",
      409,
      { refusal: "message_already_answered", sameAnswer: ownField(before, message) === said },
    );
  }
}
