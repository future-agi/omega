/** The tool call an approval card is asked for, so a surface can mark that call's row as waiting on the operator. */
import { AsyncLocalStorage } from "node:async_hooks";

const calls = new AsyncLocalStorage<string | undefined>();

/** Runs `run` so that the approval cards it raises belong to tool call `callId`. */
export function askingForToolCall<T>(callId: string | undefined, run: () => T): T {
  return calls.run(callId, run);
}

export function currentApprovalToolCallId(): string | undefined {
  return calls.getStore();
}
