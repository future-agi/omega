import type { Message } from "./types.js";
import { ownField } from "./own-fields.js";

/**
 * Text that belongs to one run (recalled memory, a host's note for this turn) and is shown behind the run's input
 * instead of in the system prompt, so the system prompt stays the same from one run to the next and a vendor's prompt
 * cache holds. Used only on a route that keeps turn hints in the transcript (`ModelProvider.keepsTurnHints`).
 */
export type RunTurnContextKind = "recall" | "note";

const KINDS: readonly RunTurnContextKind[] = ["recall", "note"];

/** The kind of run context `message` carries (`metadata.omegaTurnContext`), or undefined for any other message. */
export function runTurnContextKind(message: Message): RunTurnContextKind | undefined {
  if (message.role !== "system") return undefined;
  const metadata = ownField(message, "metadata");
  const kind = metadata === undefined ? undefined : ownField(metadata, "omegaTurnContext");
  return KINDS.find((known) => known === kind);
}

/**
 * The run context of one run. Each turn asks for the entries its request does not carry yet: the first turn gets all of
 * them, later turns none, since the runtime keeps a shown hint in the transcript. An entry comes back when its text
 * changed (a memory block edited during the run) and when the transcript lost it (a fresh start, a context view that
 * dropped it, a route that does not keep hints).
 */
export class RunTurnContext {
  private readonly entries = new Map<RunTurnContextKind, string>();

  /** Sets the text of `kind`; an empty text removes the entry. */
  set(kind: RunTurnContextKind, text: string): void {
    if (text === "") this.entries.delete(kind);
    else this.entries.set(kind, text);
  }

  /** The entries `messages` does not carry with their present text, in a fixed order. */
  missing(messages: readonly Message[]): Message[] {
    return KINDS.flatMap((kind): Message[] => {
      const content = this.entries.get(kind);
      if (content === undefined || latest(messages, kind) === content) return [];
      return [{ role: "system", content, metadata: { omegaTurnContext: kind } }];
    });
  }

  /** The characters `missing(messages)` adds to a request. */
  missingChars(messages: readonly Message[]): number {
    return this.missing(messages).reduce(
      (sum, message) => sum + (message.content as string).length,
      0,
    );
  }
}

/** The text of the last entry of `kind` in `messages`. */
export function latest(messages: readonly Message[], kind: RunTurnContextKind): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (runTurnContextKind(message) === kind)
      return typeof message.content === "string" ? message.content : undefined;
  }
  return undefined;
}
