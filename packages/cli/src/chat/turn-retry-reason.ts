/** Why a model call failed, in the words of a status line. Also for the commands without a chat, so it loads no screen. */
import { MODEL_PROVIDER_OPERATION_DEADLINE_ERROR_CODE } from "@omega/core";
import { ownField } from "../own-fields.js";
import { withoutStreamCounts } from "./stream-counts.js";

export interface ReplaySafetyShape {
  readonly attempts?: unknown;
  readonly code?: unknown;
  readonly name?: unknown;
  readonly phase?: unknown;
  readonly replaySafe?: unknown;
  readonly requestAttempts?: unknown;
  readonly cause?: unknown;
}

export function isCodexTransportShape(error: unknown): error is ReplaySafetyShape {
  if (typeof error !== "object" || error === null) return false;
  const record = error as ReplaySafetyShape;
  return (
    record.name === "CodexTransportError" ||
    record.code === "CODEX_TRANSPORT_REQUEST_FAILED" ||
    record.code === "CODEX_TRANSPORT_STREAM_DISCONNECTED"
  );
}

export function errorCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 5 && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    current = typeof current === "object" ? (current as ReplaySafetyShape).cause : undefined;
  }
  return chain;
}

export function isModelProviderOperationDeadlineError(error: unknown): boolean {
  return errorCauseChain(error).some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as ReplaySafetyShape).code === MODEL_PROVIDER_OPERATION_DEADLINE_ERROR_CODE,
  );
}

/**
 * Plain-words cause of a transient failure for the HUD status row. Presentational only — the
 * retry/fail decision stays with `isTransientChatError` (never forked here).
 */
export function turnRetryReason(error: unknown): string {
  if (isModelProviderOperationDeadlineError(error)) return "timed out";
  if (isCodexTransportShape(error)) {
    if (error.phase === "stream") return "response stream disconnected";
    return error instanceof Error && /timed? out/i.test(error.message)
      ? "timed out"
      : "network error";
  }
  const status =
    error instanceof Error ? ownField(error as { status?: unknown }, "status") : undefined;
  const statusText = typeof status === "number" || typeof status === "string" ? String(status) : "";
  // The typed transport code too: a refused connection's message ("connection refused") names no
  // cause the patterns below know, but its `ECONNREFUSED` code does.
  const code = error instanceof Error ? ownField(error as { code?: unknown }, "code") : undefined;
  const codeText = typeof code === "string" ? code : "";
  const text = `${withoutStreamCounts(error instanceof Error ? error.message : String(error))} ${statusText} ${codeText}`;
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) {
    return "rate limited";
  }
  if (/\boverloaded\b|\b529\b/i.test(text)) {
    return "provider overloaded";
  }
  if (/\btimed out\b|\btimeout\b|\bETIMEDOUT\b/i.test(text)) {
    return "timed out";
  }
  if (
    /\bfetch failed\b|\bECONN\w*\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEPIPE\b|\bsocket hang up\b|\bnetwork\b/i.test(
      text,
    )
  ) {
    return "network error";
  }
  if (/\b5\d\d\b|\bunavailable\b|\bgateway\b|web server/i.test(text)) {
    return "server error";
  }
  return "transient error";
}

/** What a person reads while a limit or an overload of the provider passes; undefined for any other failure. */
export function providerPause(error: unknown): string | undefined {
  const reason = turnRetryReason(error);
  if (reason === "rate limited") return "The provider asks for a pause";
  return reason === "provider overloaded" ? "The provider is overloaded" : undefined;
}
