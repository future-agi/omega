// What a reviewer reads of a run's input and output: chat input as messages, other values as labelled fields, the raw JSON
// kept apart. Internal ids of a chat turn are never shown.
import { chatTurnMessage } from "../chat/chat-turn.js";
import { own } from "../util/shared-guards.js";

export type Reading =
  | { readonly kind: "text"; readonly text: string; readonly raw: string }
  | { readonly kind: "fields"; readonly fields: readonly { readonly label: string; readonly text: string }[]; readonly raw: string }
  | { readonly kind: "messages"; readonly messages: readonly { readonly role: string; readonly text: string }[]; readonly raw: string };

export const EMPTY_READING: Reading = { kind: "text", text: "", raw: "" };

const compact = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value) ?? "";
const rawOf = (value: unknown): string => value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
const roleWords = (role: unknown): string => role === "assistant" || role === "agent" ? "Agent" : role === "user" ? "User" : typeof role === "string" && role !== "" ? role.charAt(0).toUpperCase() + role.slice(1) : "Message";

function fieldsOf(value: unknown, raw: string): Reading {
  if (value === undefined || value === null) return EMPTY_READING;
  if (typeof value === "string") return { kind: "text", text: value, raw: "" };
  if (typeof value === "object" && !Array.isArray(value)) {
    const fields = Object.keys(value).map((label) => ({ label, text: compact(own(value, label)) }));
    return fields.length === 0 ? { kind: "text", text: "", raw } : { kind: "fields", fields, raw };
  }
  return { kind: "text", text: compact(value), raw: "" };
}

/** A run's input: a chat turn reads as its messages; anything else as text or labelled fields. */
export function readInput(input: unknown): Reading {
  const raw = rawOf(input);
  const message = chatTurnMessage(input);
  if (message !== undefined) {
    const history = own(input, "history");
    const earlier = (Array.isArray(history) ? history as unknown[] : []).map((entry) => ({ role: roleWords(own(entry, "role")), text: compact(own(entry, "content") ?? "") }));
    return { kind: "messages", messages: [...earlier, { role: "User", text: message }], raw };
  }
  return fieldsOf(input, raw);
}

/** A run's output: the reply text when it has one, else text or labelled fields. */
export function readOutput(output: unknown): Reading {
  const content = own(output, "content");
  if (typeof content === "string" && content !== "") return { kind: "text", text: content, raw: rawOf(output) };
  return fieldsOf(output, rawOf(output));
}
