import type { DurableRunStore } from "@omega/core";
import type { ChatSessionUnusedRemoval } from "./session-store-v2.js";

const NO_PROMPT_LINE =
  'omega chat: no prompt was given, because the input was empty. Pass one as an argument (omega chat "<question>") or pipe it in.\n';

/**
 * A piped chat whose input held no word: say so on stderr, and take back the session record the launch made, so an empty
 * session does not stand in the list. A session the caller named stays: a script may count on it. The exit code and
 * stdout do not change, because a script may run on input that is empty at times.
 */
export async function reportEmptyInput(input: {
  readonly store: DurableRunStore;
  readonly recordId: string;
  readonly namedSession: boolean;
}): Promise<void> {
  process.stderr.write(NO_PROMPT_LINE);
  if (input.namedSession) return;
  const store = input.store as Partial<ChatSessionUnusedRemoval>;
  await store.removeUnused?.(input.recordId).catch(() => undefined);
}
