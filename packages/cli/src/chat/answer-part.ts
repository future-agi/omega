/**
 * Whether a frame of a model stream brings a part of the answer: text, a thought or a tool call. The Future AGI gateway
 * may already have charged for a part, so an answer that is cut after one is asked for once. A stream that only said it
 * had begun brought nothing. What is not known to be empty counts as a part.
 */

/** The frames that come before the model says, thinks or calls anything, in the Responses and the Anthropic API. */
const OPENING = new Set([
  "response.created",
  "response.queued",
  "response.in_progress",
  "message_start",
  "ping",
]);

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const isNothing = (value: unknown): boolean =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);

/** Nothing but the names in `known` says anything in `value`. */
const isEmptyBut = (value: unknown, known: readonly string[]): boolean =>
  Object.entries(value ?? {}).every(([name, given]) => known.includes(name) || isNothing(given));

/** A Chat Completions frame that only names the role, or counts tokens. */
function isRoleOnly(raw: unknown): boolean {
  const choices = field(raw, "choices");
  return (
    Array.isArray(choices) &&
    choices.every(
      (choice) =>
        isNothing(field(choice, "finish_reason")) && isEmptyBut(field(choice, "delta"), ["role"]),
    )
  );
}

/** The begin of an answer or a thought, with nothing in it yet, in the Responses and the Anthropic API. */
function isEmptyBegin(raw: unknown): boolean {
  const type = field(raw, "type");
  if (type === "response.output_item.added") {
    const item = field(raw, "item");
    const kind = field(item, "type");
    const parts = ["content", "summary", "encrypted_content"];
    return (
      (kind === "message" || kind === "reasoning") &&
      parts.every((name) => isNothing(field(item, name)))
    );
  }
  const block = field(raw, "content_block");
  const kind = field(block, "type");
  return (
    type === "content_block_start" &&
    (kind === "text" || kind === "thinking") &&
    isEmptyBut(block, ["type"])
  );
}

/** Whether `raw`, one frame as the vendor sent it, brings a part of the answer. */
export function isPartOfAnswer(raw: unknown): boolean {
  const type = field(raw, "type");
  const opens = typeof type === "string" && OPENING.has(type);
  return !(opens || isRoleOnly(raw) || isEmptyBegin(raw));
}

const lengthOf = (value: unknown): number => (typeof value === "string" ? value.length : 0);
const lengthIn = (value: unknown, names: readonly string[]): number =>
  names.reduce((sum, name) => sum + lengthOf(field(value, name)), 0);

/** How many characters of text, thoughts and tool calls `raw` adds to the answer. */
export function partLength(raw: unknown): number {
  const delta = field(raw, "delta");
  let length = lengthOf(delta) + lengthIn(delta, ["text", "thinking", "partial_json"]);
  length +=
    lengthIn(field(raw, "item"), ["name"]) + lengthIn(field(raw, "content_block"), ["name"]);
  const choices = field(raw, "choices");
  for (const choice of Array.isArray(choices) ? choices : []) {
    const given = field(choice, "delta");
    const thought = lengthIn(given, ["reasoning_content"]) || lengthIn(given, ["reasoning"]);
    length += lengthIn(given, ["content"]) + thought;
    const calls = field(given, "tool_calls");
    for (const call of Array.isArray(calls) ? calls : [])
      length += lengthIn(field(call, "function"), ["name", "arguments"]);
  }
  return length;
}
