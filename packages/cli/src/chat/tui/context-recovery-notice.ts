import type { TraceEvent } from "@omega/core";

const STOPPED = "Context recovery stopped this run: ";

/** The user-facing recovery events emitted by the runtime context manager. */
export function formatContextRecoveryNotices(events: readonly TraceEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.kind === "context.fresh_start") {
      const attempt = nonNegativeInteger(event.data.attempt);
      return [
        `Context recovery: Omega started a fresh attempt${attempt === undefined ? "" : ` (${attempt})`} from a compressed brief. Files and task state were kept; the stuck conversation was reset.`,
      ];
    }
    if (event.kind === "context.escalated") {
      const reason =
        typeof event.data.reason === "string"
          ? event.data.reason
          : "the automatic fresh-start limit was reached";
      return [
        `${STOPPED}${reason}`,
        "Next: review the last answer, then use /checkpoint-fresh to continue from a compact task brief, or /new to start over.",
      ];
    }
    return [];
  });
}

/**
 * Why Omega ended the work by itself, in plain words, when it did and nothing ran after it. The row that stays in the chat
 * has to know that before the last text of the turn is printed. `traceId`: that of the answer, because a helper that gave
 * up has not ended the work.
 */
export function ownStopWords(events: readonly TraceEvent[], traceId?: string): string | undefined {
  const own = events.filter((event) => traceId === undefined || event.traceId === traceId);
  const at = own.map((event) => event.kind).lastIndexOf("context.escalated");
  if (at < 0 || own.slice(at + 1).some((event) => event.kind === "tool.started")) return undefined;
  return plainReason(own[at]!.data.reason);
}

/** The same from a row that {@link formatContextRecoveryNotices} wrote; undefined for its other rows. */
export function ownStopInNotice(text: string): string | undefined {
  return text.startsWith(STOPPED) ? plainReason(text.slice(STOPPED.length)) : undefined;
}

function plainReason(reason: unknown): string {
  return typeof reason === "string" && /^Tool .* repeated \d+ times/su.test(reason)
    ? "the same step again and again, no progress"
    : "no progress";
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
