import type { TraceEvent } from "@omega/core";
import { maskEchoedSpan } from "./environment-variable-name.js";

/**
 * The stderr lines `omega run` writes after a run, one per tool call whose text the untrusted-result screen changed
 * before the model read it (the run's `tool.result.screened` events): the tool, the call, how many parts were replaced
 * and their classes, and where the full output is. The screened text itself is not in the line.
 */
export function screenedToolTextLines(events: readonly TraceEvent[], eventMode: boolean): string[] {
  const where = eventMode
    ? "The full output is on that call's tool.finished line above."
    : "The run keeps the full output: omega run --events prints it on that call's tool.finished line.";
  return events.filter((event) => event.kind === "tool.result.screened").map((event) => {
    const data = event.data;
    const count = typeof data.neutralised === "number" ? data.neutralised : 0;
    const classes = Array.isArray(data.classes) ? data.classes.filter((item): item is string => typeof item === "string") : [];
    const what = `replaced ${count} ${count === 1 ? "part" : "parts"}${classes.length > 0 ? ` (${classes.join(", ")})` : ""}`;
    const bound = data.complete === false ? " and withheld text past its scan bound" : "";
    const of = data.ok === false ? "the error from" : "the result of";
    const call = typeof data.callId === "string" ? ` (call ${maskEchoedSpan(data.callId)})` : "";
    return `omega run: the screen ${maskEchoedSpan(what)}${bound} in ${of} tool ${maskEchoedSpan(data.name)}${call} before the model read it. ${where}`;
  });
}
