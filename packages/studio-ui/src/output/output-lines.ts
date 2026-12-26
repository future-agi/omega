// What the project printed, as the Program output drawer keeps and shows it: one concern, no React. A row is a line, or a
// gap that says how many lines are missing. The page keeps as many lines as Studio does; older ones go into the gap at the top.
import type { StudioOutputDroppedEvent, StudioOutputEvent } from "@omega/studio-protocol/client";

/** As many lines as Studio keeps (STUDIO_OUTPUT_LIMITS.lines). */
export const MAX_OUTPUT_LINES = 2_000;

export type OutputRow =
  | {
      readonly kind: "line";
      readonly id: number;
      readonly at: string;
      readonly problem: boolean;
      readonly text: string;
      readonly cut: boolean;
      readonly runs: readonly string[];
    }
  | { readonly kind: "gap"; readonly id: number; readonly at: string; readonly lines: number };

/** The row of one frame; undefined for a frame that is none. */
export function outputRow(
  id: string | undefined,
  event: string,
  data: string,
): OutputRow | undefined {
  if (event !== "studio.output" && event !== "studio.output.dropped") return undefined;
  const value = JSON.parse(data) as StudioOutputEvent | StudioOutputDroppedEvent,
    number = Number(id);
  return value.kind === "studio.output.dropped"
    ? { kind: "gap", id: number, at: value.at, lines: value.lines }
    : {
        kind: "line",
        id: number,
        at: value.at,
        problem: value.stream === "stderr",
        text: value.text,
        cut: value.cut === true,
        runs: value.runs,
      };
}

/** `rows` and then `fresh`, the newest lines of both. An id that is not higher than the last one is of a new start of Studio: only it counts. */
export function withRows(
  rows: readonly OutputRow[],
  fresh: readonly OutputRow[],
): readonly OutputRow[] {
  let kept = [...rows];
  for (const row of fresh) {
    if (kept.length > 0 && row.id <= kept.at(-1)!.id) kept = [];
    kept.push(row);
  }
  const over = kept.filter(({ kind }) => kind === "line").length - MAX_OUTPUT_LINES;
  if (over <= 0) return kept;
  let lines = 0,
    gone = 0,
    at = 0;
  for (; at < kept.length && gone < over; at += 1) {
    const row = kept[at]!;
    if (row.kind === "gap") lines += row.lines;
    else {
      lines += 1;
      gone += 1;
    }
  }
  const last = kept[at - 1]!;
  return [{ kind: "gap", id: last.id, at: last.at, lines }, ...kept.slice(at)];
}

/** The lines that came while `runId` was going, with the gaps between them. A run going is a time: another one may have printed them. */
export function rowsWhile(
  rows: readonly OutputRow[],
  runId: string | undefined,
): readonly OutputRow[] {
  const during = (row: OutputRow) =>
    row.kind === "line" && runId !== undefined && row.runs.includes(runId);
  const first = rows.findIndex(during);
  if (first === -1) return [];
  let last = rows.length - 1;
  while (!during(rows[last]!)) last -= 1;
  return rows.slice(first, last + 1).filter((row) => row.kind === "gap" || during(row));
}

export function rowsWith(rows: readonly OutputRow[], find: string): readonly OutputRow[] {
  const words = find.trim().toLowerCase();
  return words === ""
    ? rows
    : rows.filter((row) => row.kind === "line" && row.text.toLowerCase().includes(words));
}

const two = (value: number, places = 2) => String(value).padStart(places, "0");

/** The time of day on this machine, to the millisecond. */
export function clock(at: string): string {
  const time = new Date(at);
  return Number.isNaN(time.getTime())
    ? ""
    : `${two(time.getHours())}:${two(time.getMinutes())}:${two(time.getSeconds())}.${two(time.getMilliseconds(), 3)}`;
}

export function gapWords(lines: number): string {
  return lines === 1
    ? "1 line is missing here."
    : `${lines.toLocaleString("en-US")} lines are missing here: Studio keeps the newest ones only.`;
}

/** What Save writes: one line of the program on one line of the file. */
export function outputText(rows: readonly OutputRow[]): string {
  return `${rows.map((row) => (row.kind === "gap" ? `(${gapWords(row.lines)})` : `${row.at} ${row.problem ? "err" : "out"} ${row.text}${row.cut ? " (cut)" : ""}`)).join("\n")}\n`;
}
