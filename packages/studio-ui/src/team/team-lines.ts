// What a turn's team said, in words: one concern. An answer that reads as the words of the agents that ran, each
// part led by the next agent's name and a colon, in the order they ran ("Planner: ... Reviewer: ..."), splits into
// one line per agent. Any other answer does not split: it is not read as theirs.

import type { StudioAgentRun } from "@omega/studio-protocol/client";

export interface TeamLine { readonly run: StudioAgentRun; readonly name: string; readonly words: string }

/** The name an agent run shows: its spec's name, else its id. */
export function agentRunName(run: StudioAgentRun): string {
  return run.agentName ?? run.agentId;
}

/** One line per agent run when `answer` is exactly their words led by their names, in order; else undefined. */
export function teamLines(runs: readonly StudioAgentRun[], answer: string): readonly TeamLine[] | undefined {
  if (runs.length === 0) return undefined;
  const text = answer.trim();
  const leads = runs.map((run) => `${agentRunName(run)}:`);
  if (!text.startsWith(leads[0]!)) return undefined;
  const lines: TeamLine[] = [];
  let from = 0;
  for (let index = 0; index < runs.length; index++) {
    const start = from + leads[index]!.length;
    const next = leads[index + 1];
    const end = next === undefined ? text.length : leadAt(text, next, start);
    if (end < 0) return undefined;
    const words = text.slice(start, end).trim();
    if (words === "") return undefined;
    lines.push({ run: runs[index]!, name: agentRunName(runs[index]!), words });
    from = end;
  }
  return lines;
}

/** Where `lead` starts a part of `text` after `from` (at a word's start), or -1. */
function leadAt(text: string, lead: string, from: number): number {
  for (let at = text.indexOf(lead, from); at !== -1; at = text.indexOf(lead, at + 1)) {
    if (/\s/.test(text[at - 1] ?? "")) return at;
  }
  return -1;
}
