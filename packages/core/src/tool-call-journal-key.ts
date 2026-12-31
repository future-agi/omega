/**
 * The key of the journal entry a tool call stands under, on the call's context: a crew kicked off with `{ within: context }`
 * (crew-tasks.ts) keys its own journal steps by it. The runtime and the workflow runner spread it into the context of each
 * call; a call that call makes gets a copy. `undefined` when the call is not journaled.
 *
 * Internal to `@omega/core`: not exported from the package.
 */
import { ownField } from "./own-fields.js";
import type { ToolExecutionContext } from "./types.js";

const JOURNAL_KEY = Symbol("omega.toolCall.journalKey");

export function withToolCallJournalKey(key: string | undefined): {
  readonly [JOURNAL_KEY]: string | undefined;
} {
  return { [JOURNAL_KEY]: key };
}

export function toolCallJournalKey(context: ToolExecutionContext): string | undefined {
  return ownField(context, JOURNAL_KEY) as string | undefined;
}
