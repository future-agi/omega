import { besideStillOpen } from "./run-tested.js";
import type { TuiMessage } from "./types.js";
import type { WorkFacts } from "./work-flow.js";

/** The line that is said once about how to see the steps (run-status.ts): it answers nothing. */
const isSaidOnce = ({ id }: TuiMessage): boolean => id.startsWith("run-once-");
const isWork = ({ id }: TuiMessage): boolean => id.startsWith("run-closed-");

/**
 * The rows that a run leaves, in the order in which things happened: first the row about its work, then the answer that came out of it. A row
 * below the answer would be read last and would look like its end. Only the line that is said once stands behind the answer. With something
 * still open (`Still open: ...` comes below) the row about the work claims no success.
 */
export function workBeforeAnswer(rows: readonly TuiMessage[]): readonly TuiMessage[] {
  const answer = rows.map(({ role }) => role).lastIndexOf("assistant");
  if (answer < 0) return rows;
  const isOpen = rows[answer]!.stillOpen === true;
  const before = rows.slice(0, answer);
  return [
    ...before
      .filter((row) => !isSaidOnce(row))
      .flatMap((row) => (isOpen && isWork(row) ? withoutProof(row) : [row])),
    rows[answer]!,
    ...before.filter(isSaidOnce),
    ...rows.slice(answer + 1),
  ];
}

function withoutProof(row: TuiMessage): readonly TuiMessage[] {
  const text = besideStillOpen(row.text);
  if (row.work === undefined) return text === "" ? [] : [{ ...row, text }];
  const { proof: _, ...work }: WorkFacts = row.work;
  return [{ ...row, text, work }];
}
