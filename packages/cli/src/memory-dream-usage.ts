import { ownField } from "./own-fields.js";

export const MEMORY_DREAM_RUN_USAGE =
  'omega memory dream run [--store .omega/memory.json] [--dry-run] [--max-cost <usd>] [--max-tokens <n>] [--scope workspace] [--without-undo] [--json]';
export const MEMORY_DREAM_SCHEDULE_USAGE =
  'omega memory dream schedule [--store .omega/memory.json] [--cron "0 3 * * *"] [--idle-after <duration>] [--max-cost <usd>] [--max-tokens <n>] [--enable|--disable] [--json]';
export const MEMORY_DREAM_STATUS_USAGE =
  'omega memory dream status [--store .omega/memory.json] [--json]';
export const MEMORY_DREAM_HISTORY_USAGE =
  'omega memory dream history [--store .omega/memory.json] [--limit 20] [--json]';
export const MEMORY_DREAM_ROLLBACK_USAGE =
  'omega memory dream rollback <dreamId> [--store .omega/memory.json] [--json]';
/** The state of a dream in a list. One that was stopped finished no phase; what it changed until then can be rolled back. */
export function dreamState(receipt: { readonly status: string; readonly phases: readonly unknown[] }): string {
  return receipt.status === "applied" && receipt.phases.length === 0 ? "interrupted" : receipt.status;
}
/** What a rollback says about memories it left alone, or `undefined` when there are none. */
export function leftAsTheyAre(ids: readonly string[] | undefined): string | undefined {
  if (ids === undefined || ids.length === 0) return undefined;
  const named = ids.slice(0, 10).join(", ") + (ids.length > 10 ? ` and ${ids.length - 10} more` : "");
  return `Left as they are: ${named}. They were changed or removed after the dream changed them.`;
}
/** Flag of a dream that may run without an undo. */
export const WITHOUT_UNDO_FLAG = "--without-undo";
/** What a finished dream that has no undo says. */
export const NO_UNDO_LINE = "Undo: none. This dream changed more memories than one undo can hold.";
/** Rethrow the error of a dream; one that stopped at the undo limit also says how to run it all the same. */
export function withoutUndoAdvice(error: unknown): never {
  if (error instanceof Error && ownField(error, "code") === "DREAM_UNDO_TOO_LARGE" && ownField(error, "details") === undefined) {
    error.message += ` Add ${WITHOUT_UNDO_FLAG} to run it without an undo.`;
  }
  throw error;
}
