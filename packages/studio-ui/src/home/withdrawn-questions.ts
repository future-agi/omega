// The questions that nobody can answer any more, for the start page: one concern. An agent's question ("wants to run send_refund") waits
// inside its run, so a run that is cut off, mostly by a save, takes it along. It would be gone from Waiting for you without a word; Home
// says it was withdrawn, why, and where to ask again. Read only for conversations whose newest run is cut off, once for each such run:
// the row goes as soon as the conversation goes on, and a day later at the latest.

import {
  listInterrupts,
  type StudioInterrupt,
  type StudioProjectState,
} from "@omega/studio-protocol/client";
import { useState } from "react";
import { useLoad } from "../app/hooks.js";

/** No reminder of yesterday's work. */
const SAID_FOR_MS = 24 * 60 * 60 * 1_000;
/** The newest of them: the start page does not grow with every save. */
const SAID_AT_MOST = 3;
/** The server withdraws a run's questions in the moment it ends the run; an older one belongs to a stop before a Continue. */
const SAME_MOMENT_MS = 5_000;

export interface CutOffRun {
  readonly threadId: string;
  readonly runId: string;
  readonly at: string;
}

/** The conversations that stand at a run which was cut off lately, newest first. */
export function cutOffRuns(project: StudioProjectState, now: number): readonly CutOffRun[] {
  return Object.values(project.threads)
    .flatMap((thread): CutOffRun[] => {
      const run =
        thread.lastRunId === null || thread.lastRunStatus !== "interrupted"
          ? undefined
          : project.runs[thread.lastRunId];
      if (run === undefined || run.status !== "interrupted") return [];
      return now - Date.parse(run.updatedAt) < SAID_FOR_MS
        ? [{ threadId: thread.id, runId: run.id, at: run.updatedAt }]
        : [];
    })
    .sort((one, other) => other.at.localeCompare(one.at));
}

/** The question that ended with the run, if it waited for one: the first of several. */
export function questionOf(
  run: CutOffRun,
  withdrawn: readonly StudioInterrupt[],
): StudioInterrupt | null {
  const ended = Date.parse(run.at);
  return (
    withdrawn
      .filter(
        (item) =>
          item.runId === run.runId &&
          item.kind !== "breakpoint" &&
          Math.abs(Date.parse(item.updatedAt) - ended) < SAME_MOMENT_MS,
      )
      .sort((one, other) => one.createdAt.localeCompare(other.createdAt))[0] ?? null
  );
}

export function useWithdrawnQuestions(
  project: StudioProjectState,
  now: number,
): readonly StudioInterrupt[] {
  const runs = cutOffRuns(project, now);
  const [read] = useState(() => new Map<string, StudioInterrupt | null>());
  const wanted = runs.filter((run) => !read.has(run.runId));
  // A read that fails says nothing: the row is a help, never an error of the page. It is asked again with the next run that is cut off.
  useLoad(`home-withdrawn:${wanted.map((run) => run.runId).join(",")}`, async (api) => {
    const [first] = wanted;
    if (first === undefined) return;
    // One question for all of them: a day of work can leave hundreds of chats cut off, most of them without a question.
    const { interrupts } = await listInterrupts(api, {
      status: "withdrawn",
      ...(wanted.length === 1 ? { runId: first.runId } : {}),
    });
    for (const run of wanted) read.set(run.runId, questionOf(run, interrupts));
  });
  return runs.flatMap((run) => read.get(run.runId) ?? []).slice(0, SAID_AT_MOST);
}
