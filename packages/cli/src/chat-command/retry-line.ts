/** What line mode says while a failed model request waits to be sent again. */
import { ModelStreamInterruptedError, modelErrorHttpStatus } from "@omega/core";
import { errorPage } from "../chat/one-shot-turn-failure.js";
import { isInteractiveChatIo } from "../chat/terminal-io.js";
import { formatDelaySeconds, turnRetryReason } from "../chat/tui/turn-retry.js";
import type { ChatCommandIo } from "../chat/types.js";
import { writeOut } from "../chat/utils.js";
import { cutForDisplay } from "../display-cut.js";
import { maskCaughtErrorText } from "../environment-variable-name.js";
import { localServerNotRunning, refusedModelAddress } from "../model-network-error.js";

/** Why a model request failed, in words of our own: the vendor's text can be long, and can hold part of a key. */
export function modelRetryReason(error: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const notRunning = localServerNotRunning(error, env)?.what;
  if (notRunning !== undefined) return notRunning;
  const address = refusedModelAddress(error);
  if (address !== undefined) return `${address} refused the connection`;
  if (error instanceof ModelStreamInterruptedError) return "the answer broke off";
  const page = errorPage(error instanceof Error ? error.message : String(error));
  if (page !== undefined) return `the model provider answered ${page}`;
  const status = modelErrorHttpStatus(error);
  const code = status === undefined ? "" : ` (${status})`;
  const reason = turnRetryReason(error);
  if (status === 429 || reason === "rate limited")
    return `the model provider's rate limit is reached${code}`;
  if (status === 503 || status === 529 || reason === "provider overloaded")
    return `the model provider is busy${code}`;
  if (status !== undefined && status >= 500) return `the model provider has a server error${code}`;
  switch (reason) {
    case "timed out":
      return "the model provider did not answer in time";
    case "network error":
      return "the connection to the model provider failed";
    case "response stream disconnected":
      return "the answer broke off";
    case "server error":
      return "the model provider has a server error";
    default:
      return `the model request failed${code}`;
  }
}

/**
 * Says why a request is sent again and after how long, and returns the cause for the activity line. At a terminal this
 * is one line on stdout. A script may read stdout, so there the line stays as it always was and the plain words go to
 * stderr. `--json` prints neither.
 */
export function tellRetryWait(
  {
    io,
    json,
    maxRetries,
  }: { readonly io: ChatCommandIo; readonly json: boolean; readonly maxRetries: number },
  wait: {
    readonly error: unknown;
    readonly retry: number;
    readonly delayMs: number;
    readonly windowRemainingMs?: number | undefined;
  },
): string {
  const { error, retry, delayMs, windowRemainingMs: left } = wait;
  const text = error instanceof Error ? error.message : String(error);
  const detail = cutForDisplay(maskCaughtErrorText(error, text), 60);
  if (json) return detail;
  const reason = modelRetryReason(error, io.env);
  const count =
    left === undefined
      ? `retry ${retry} of ${maxRetries}`
      : `retry ${retry}, ${formatDelaySeconds(left)} left`;
  const plain = `${reason}; trying again in ${formatDelaySeconds(delayMs)} (${count})`;
  if (isInteractiveChatIo(io)) {
    writeOut(io, `\n  ↻ ${plain}\n  `);
    return reason;
  }
  const progress =
    left === undefined ? `${retry}/${maxRetries}` : `${retry} (${(left / 1000).toFixed(1)}s left)`;
  writeOut(io, `\n  ↻ transient error (${detail}); retrying ${progress}…\n  `);
  (io.stderr ?? process.stderr).write(`omega chat: ${plain}\n`);
  return detail;
}
