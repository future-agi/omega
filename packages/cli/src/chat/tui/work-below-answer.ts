import { besideStillOpen } from "./run-tested.js";
import type { TuiMessage } from "./types.js";

/** The row about the work, and the line that is said once with it (run-status.ts). */
const isAboutWork = ({ id }: TuiMessage): boolean => /^run-(?:once|closed-)/u.test(id);

/**
 * The rows that a run leaves come with the row about its work in front of the answer. In the chat the answer stands first, and right under
 * it, in one dim row, what was done for it. With something still open (`Still open: ...` comes below) that row claims no success.
 */
export function workBelowAnswer(rows: readonly TuiMessage[]): readonly TuiMessage[] {
  const answer = rows.map(({ role }) => role).lastIndexOf("assistant");
  const before = rows.slice(0, Math.max(0, answer));
  if (!before.some(isAboutWork)) return rows;
  return [
    ...before.filter((row) => !isAboutWork(row)),
    rows[answer]!,
    ...before.filter(isAboutWork).flatMap((row) => {
      if (rows[answer]!.stillOpen !== true || !row.id.startsWith("run-closed-")) return [row];
      const text = besideStillOpen(row.text);
      return text === "" ? [] : [{ ...row, text }];
    }),
    ...rows.slice(answer + 1),
  ];
}
