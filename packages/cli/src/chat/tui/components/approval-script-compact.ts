/**
 * The compact view of an orchestration-script approval card (orchestration-script-card.ts): the header lines that
 * name the script (kind, bytes, lines, sha256) and anything that warns, the first lines of the script, and one
 * row that says how to see the rest. The full card text is untouched: `v` opens it, and an approval still waits for
 * every row of it to have been on screen. Pure, no Ink.
 */
import type { ApprovalTyped } from "./approval-card-layout.js";

/** Script lines the compact card shows before its toggle row. */
export const SCRIPT_COMPACT_LINES = 4;

/** Summary rows of the full card that only the full view shows. */
const SUMMARY_ROW = /^(?:Agents it names|Agents it is allowed|Progress steps it names|Limits if it starts|Each agent it starts|Run: new run|Args: )/u;
const NUMBERED = /^ *\d+ │ /u;

export interface CompactScriptDetail {
  /** The compact body: kept header lines, then the first script lines. */
  readonly text: string;
  /** Numbered script lines on the full card. */
  readonly scriptLines: number;
  /** Something of the full card (script lines, summary rows or args) is not in `text`. */
  readonly hidden: boolean;
}

/** Reads the card text the gate renders; a detail that is not a script card comes back whole. */
export function compactScriptDetail(detail: string, keep = SCRIPT_COMPACT_LINES): CompactScriptDetail {
  const lines = detail.split("\n");
  const scriptAt = lines.findIndex((line) => line.startsWith("Script (every byte"));
  if (scriptAt < 0) return { text: detail, scriptLines: 0, hidden: false };
  const argsFrom = lines.findIndex((line, index) => index > scriptAt && line.startsWith("Args (every byte"));
  const argsAt = argsFrom < 0 ? lines.length : argsFrom;
  const head = lines.slice(0, scriptAt).filter((line) => !SUMMARY_ROW.test(line));
  const script = lines.slice(scriptAt + 1, argsAt);
  const text = [...head, ...script.slice(0, keep)].join("\n");
  return { text, scriptLines: script.length, hidden: text !== detail };
}

/** The toggle row under the compact card: what `v` shows (`key` is `v`, or `ctrl-o` once `v` is text). */
export function scriptCardToggleRow(scriptLines: number, shownRows: readonly { readonly text: string }[], key: string): string {
  const shown = shownRows.filter((row) => NUMBERED.test(row.text)).length;
  const more = Math.max(0, scriptLines - shown);
  return `… show all (${key})${more > 0 ? ` · +${more} more ${more === 1 ? "line" : "lines"}` : ""} · agents, limits, args`;
}

/** The footer of a script card: the one-key choices once they work; Tab and Enter work throughout. */
export function approvalScriptFooterHint(label: string, armed: boolean, typed: ApprovalTyped): string {
  if (typed === "asks") return "⌫ takes it back · esc deny · ctrl-c stop";
  if (typed) return "⏎ answers with what you typed · ⌫ deletes · esc deny · ctrl-c stop";
  return armed
    ? `a approve · d deny · v view all · ↑/↓/tab select · ⏎ ${label} · ctrl-c stop`
    : `↑/↓ or tab select · ⏎ ${label} · esc deny · or type what to do instead · ctrl-c stop`;
}
