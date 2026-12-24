/**
 * Whether a frame of a model stream brings a part of the answer: text, a thought or a tool call. The Future AGI gateway
 * may already have charged for a part, so an answer that breaks off after one is asked for once. A stream that only
 * said it had begun brought nothing. What is not known to be empty counts as a part.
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

/** Reads the bytes of a model stream as they come and says whether a part of the answer was among them. */
export function createAnswerPartReader(): { read(chunk: Uint8Array): void; hasPart(): boolean } {
  const decoder = new TextDecoder();
  let line = "";
  let part = false;
  const judge = (whole: string): void => {
    if (whole === "" || /^(?::|event:|id:|retry:)/u.test(whole)) return;
    try {
      part = !whole.startsWith("data:") || isPartOfAnswer(JSON.parse(whole.slice(5)));
    } catch {
      part = true;
    }
  };
  return {
    read(chunk) {
      if (part) return;
      const lines = (line + decoder.decode(chunk, { stream: true })).split(/\r?\n/u);
      line = lines.pop() ?? "";
      for (const whole of lines) if (!part) judge(whole);
    },
    // A line that is not whole yet may hold anything.
    hasPart: () => part || !(line === "" || line.startsWith(":")),
  };
}
