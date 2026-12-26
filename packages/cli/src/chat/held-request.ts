/**
 * A provider can keep a request in its queue and send only signs of life until its turn comes. The busy line says so,
 * because a person cannot tell that from a model that thinks. Core writes down what comes of an answer
 * (model-answer-line.ts) in every line that is open around the call; this one is read for the screen.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { readWithin } from "./model-call-account.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";

interface AnswerLine {
  readonly outer?: AnswerLine | undefined;
  aliveAt?: number;
  wordAt?: number;
}
/** Core opens its lines under the same symbol. */
const lines = ((globalThis as Record<symbol, unknown>)[
  Symbol.for("omega.model-call.answer-line")
] ??= new AsyncLocalStorage<AnswerLine>()) as AsyncLocalStorage<AnswerLine>;

/** The requests that a person waits for, when each began, and whose they are. */
const asked = new Map<AnswerLine, { readonly since: number; readonly from: string }>();

const SHOWN_AFTER_MS = 30_000;
/** A provider that queues a request sends its signs again and again. One at the beginning says nothing. */
const STILL_ALIVE_AFTER_MS = 10_000;
/** The signs of life have an end too; the silence after them is told by other words. */
const LONGEST_PAUSE_MS = 60_000;

/** `provider` with the note about its waiting requests. It must be the chat's own wrapper: its stream is replaced. */
export function noteHeldRequests<T extends ModelProvider>(
  provider: T,
  isShown: (request: ModelRequest) => boolean,
): T {
  const { stream } = provider;
  if (stream === undefined) return provider;
  provider.stream = async function* (request) {
    const line: AnswerLine = { outer: lines.getStore() };
    if (isShown(request)) asked.set(line, { since: performance.now(), from: nameOf(provider.id) });
    try {
      yield* readWithin(
        (step) => lines.run(line, step),
        () => stream.call(provider, request),
      );
    } finally {
      asked.delete(line);
    }
  };
  return provider;
}

/** What the busy line says while a provider holds a request and has not sent a word. */
export function heldRequestWait(now = performance.now()): string | undefined {
  for (const [{ aliveAt, wordAt }, { since, from }] of asked) {
    if (wordAt !== undefined || aliveAt === undefined || now - since < SHOWN_AFTER_MS) continue;
    if (aliveAt - since < STILL_ALIVE_AFTER_MS || now - aliveAt > LONGEST_PAUSE_MS) continue;
    return `no word from ${from} for ${elapsed(now - since)}`;
  }
  return undefined;
}

/** The name a person knows, without what stands in brackets behind it. */
const nameOf = (id: string): string =>
  chatProviderCatalogEntryForBackend(id)?.label.replace(/ \(.*\)$/u, "") ?? "the provider";

/** As the busy line writes its own time. */
function elapsed(ms: number): string {
  const seconds = Math.floor(ms / 1_000);
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
