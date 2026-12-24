/**
 * Keeps the run's own resend of a cut answer to answers of which nothing had come.
 *
 * The full screen lets the run ask once more when a connection broke in the middle of an answer. The Future AGI gateway
 * may already have charged for the part that came, so once text, thinking or a tool call arrived, it is not asked again
 * by the run. A stream that only said it had begun brought nothing: without a second request the message would have no
 * answer at all.
 */
import {
  isModelStreamInterruptedError,
  isModelTransportRetriesExhausted,
  type ModelProvider,
  type ModelStreamEvent,
} from "@omega/core";

/** What the Responses API sends before the model says, thinks or calls anything. */
const OPENING = new Set(["response.created", "response.queued", "response.in_progress"]);

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const isNothing = (value: unknown): boolean =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);

/** A Chat Completions frame that only names the role, or counts tokens. */
function isRoleOnly(raw: unknown): boolean {
  const choices = field(raw, "choices");
  if (!Array.isArray(choices)) return false;
  return choices.every((choice) => {
    const delta = field(choice, "delta") ?? {};
    const named = Object.entries(delta).filter(([name]) => name !== "role");
    return (
      isNothing(field(choice, "finish_reason")) && named.every(([, value]) => isNothing(value))
    );
  });
}

/** A Responses event for an answer or a thought that begins, with nothing in it yet. */
function isEmptyItem(raw: unknown): boolean {
  const item = field(raw, "item");
  const type = field(item, "type");
  return (
    field(raw, "type") === "response.output_item.added" &&
    (type === "message" || type === "reasoning") &&
    ["content", "summary", "encrypted_content"].every((name) => isNothing(field(item, name)))
  );
}

/** Whether `event` brings a part of the answer. What is not known to be empty counts as a part. */
function bringsPart({ kind, ...event }: ModelStreamEvent): boolean {
  if (kind === "model.stream.started" || kind === "model.stream.retracted") return false;
  if (kind !== "model.stream.raw") return true;
  const raw = field(event, "raw");
  const type = field(raw, "type");
  const opens = typeof type === "string" && OPENING.has(type);
  return !(opens || isRoleOnly(raw) || isEmptyItem(raw));
}

/**
 * An answer of `provider` that was cut after a part of it came tells the run not to send the request again. The
 * `stream` of `provider` is replaced.
 */
export function resendOnlyEmptyCuts(provider: ModelProvider): void {
  const { stream } = provider;
  if (stream === undefined) return;
  provider.stream = async function* (request) {
    let part = false;
    try {
      for await (const event of stream.call(provider, request)) {
        part ||= bringsPart(event);
        yield event;
      }
    } catch (error) {
      // When a layer below has already sent the request again, the run does not do so either.
      if (part && isModelStreamInterruptedError(error) && !isModelTransportRetriesExhausted(error))
        Object.defineProperty(error, "replaySafe", { value: false, configurable: true });
      throw error;
    }
  };
}
