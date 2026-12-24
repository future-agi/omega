/** The run an approval card is asked for, when it is not the chat turn itself (a society member). */
import { AsyncLocalStorage } from "node:async_hooks";

export interface ApprovalOwner {
  /** Aborts when the owner no longer wants the answer (the member was stopped); its open or queued card is withdrawn. */
  readonly signal?: AbortSignal;
  /** Pauses the owner's own timeout while its card waits; the returned function resumes it. */
  readonly pauseTimeout?: () => () => void;
  /** Who asks, for the card's "from" line (a society member's role). Display only. */
  readonly label?: string;
}

const owners = new AsyncLocalStorage<ApprovalOwner | undefined>();

/** Runs `run` so that the approval cards it raises belong to `owner`. */
export function askingForOwner<T>(owner: ApprovalOwner | undefined, run: () => T): T {
  return owners.run(owner, run);
}

export function currentApprovalOwner(): ApprovalOwner | undefined {
  return owners.getStore();
}

/** The surface's prompt signal, joined with the current owner's so either one withdraws the card. */
export function withApprovalOwnerSignal(surface: AbortSignal | undefined): AbortSignal | undefined {
  const owner = currentApprovalOwner()?.signal;
  if (owner === undefined) return surface;
  return surface === undefined ? owner : AbortSignal.any([surface, owner]);
}
