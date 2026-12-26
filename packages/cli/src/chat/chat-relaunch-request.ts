/**
 * The request for another chat that `/cd` and `/restart` leave behind (chat-relaunch.ts runs it).
 * On its own, so the background runtime can ask for it without loading what replaces the process.
 */
import type { CarriedAutoModel } from "./auto-model-carried.js";

export interface ChatRelaunchRequest {
  /** The `omega chat` arguments (without `chat`). */
  readonly args: readonly string[];
  /** The folder the new chat runs in. */
  readonly cwd: string;
  /** Set by `/restart`: this process becomes the install's own `omega` command instead of waiting for a child. */
  readonly restart?: { readonly command: string; readonly note: string };
  /** Its environment, when it is not the one of this chat: the profile of a project stays behind with that project. */
  readonly env?: NodeJS.ProcessEnv;
  /** The saved record of the chat that opens: its unsent text is kept under it (tui/composer-draft-store.ts). */
  readonly recordId?: string;
  /** Set while Omega picks the model of each turn (`/model auto`), so the new chat goes on with that. */
  readonly autoModel?: CarriedAutoModel | undefined;
  /** One line for the terminal, before the new chat opens. */
  readonly note?: string;
}

let pending: ChatRelaunchRequest | undefined;

export function requestChatRelaunch(request: ChatRelaunchRequest): void {
  pending = request;
}

export function pendingChatRelaunch(): ChatRelaunchRequest | undefined {
  return pending;
}

/** Return the pending request and clear it. */
export function takeChatRelaunch(): ChatRelaunchRequest | undefined {
  const request = pending;
  pending = undefined;
  return request;
}
