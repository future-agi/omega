/**
 * A reader's own rule on a search: which records the one who asks may use, beside what the query's scopes and ids decide.
 *
 * The chat of `omega chat --user <id>` reads a store that other users of the project write too. A filter on the results is too
 * late for it: with a selector, the search has shown its candidates to a model before it returns. The admission law asks the
 * rule instead, so a record it withholds is no candidate of any stage. A rule only takes records away: what the query's
 * scopes and ids withhold stays withheld whatever it answers.
 *
 * The query carries the rule under a symbol, as an own field, so every copy of the query (`{ ...query, limit }`) keeps it and
 * a store that does not know it is not affected. It is internal to the Omega packages.
 */
import type { MemoryQuery, MemoryRecord } from "../types.js";

/** The query field that holds the {@link MemoryReaderRule}. `@omega/cli` sets it under the same registered symbol. */
export const MEMORY_READER_RULE_SYMBOL = Symbol.for("omega.memory.readerRule");

export interface MemoryReaderRule {
  /** Called with the records an admission pass starts from, before any of them is judged. */
  readonly over: (records: readonly MemoryRecord[]) => void;
  readonly admits: (record: MemoryRecord) => boolean;
}

function readerRuleOf(query: MemoryQuery): MemoryReaderRule | undefined {
  return Object.getOwnPropertyDescriptor(query, MEMORY_READER_RULE_SYMBOL)?.value as
    | MemoryReaderRule
    | undefined;
}

/** Show the rule of `query`, when it has one, the records an admission pass starts from. */
export function openMemoryReaderPass(records: readonly MemoryRecord[], query: MemoryQuery): void {
  readerRuleOf(query)?.over(records);
}

const READER_WITHHELD = Object.freeze({
  admitted: false,
  gate: "owner_mismatch",
  detail: "the reader's own rule withholds the record",
} as const);

/** The verdict that withholds `record` from the reader of `query`; undefined when the query has no rule or the rule admits it. */
export function memoryReaderWithheld(
  record: MemoryRecord,
  query: MemoryQuery,
): typeof READER_WITHHELD | undefined {
  const rule = readerRuleOf(query);
  return rule === undefined || rule.admits(record) ? undefined : READER_WITHHELD;
}
