// Which run's input names a conversation titled by its input: its first turn as it reads today. A fork or replay
// of the first turn is that turn again with another input, so the title follows the branch shown, else the newest branch
// of the first turn (a fork of a fork that ran with 77 is named by 77, not by the 42 first asked). A later turn leaves it
// on the first turn. One concern, pure.

import type { StudioThread, StudioThreadRun } from "@omega/studio-protocol/client";
import { listedTurns, storyPlan, type ChatPlace } from "../story/turn-model.js";

type TitleRuns = readonly { readonly id: string; readonly parentRunId?: string | undefined; readonly relation?: StudioThreadRun["relation"] | undefined; readonly chat?: ChatPlace | undefined }[];

/** The run whose input titles a conversation of these runs (oldest first): the first turn's branch shown, else its newest. In a chat the branch that the run shown is on. */
export function titleRunOf(runs: TitleRuns, shownRunId?: string): string | undefined {
  const turns = listedTurns(runs), first = turns[0];
  if (first === undefined) return undefined;
  if (first.after !== undefined) {
    const shown = turns.find((turn) => turn.versions.some((version) => version.runId === shownRunId));
    return storyPlan(turns, new Map(shown === undefined ? [] : [[shown.number, shownRunId!]])).shown[0]?.version.runId;
  }
  return first.versions.find((version) => version.runId === shownRunId)?.runId ?? first.versions.at(-1)?.runId;
}

/** The run whose input titles a conversation the server names by its id (thread-words.ts threadTitle), else undefined. */
export function titleRun(thread: Pick<StudioThread, "id" | "name"> & { readonly runs: TitleRuns }, shownRunId?: string): string | undefined {
  return thread.name === thread.id ? titleRunOf(thread.runs, shownRunId) : undefined;
}
