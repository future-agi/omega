// The words the tracing project screens use: one concern, pure. A name is checked here, in words, before the server is asked; the server's own
// answer (a name already taken, a caller it cannot name) is shown as it gave it.

import { STUDIO_PROJECT_LIMITS, STUDIO_PROJECT_NAME_PATTERN, type StudioTracingProject } from "@omega/studio-protocol/client";
import { routeHash, runOpenRoute } from "../router/routes.js";

const NAME = new RegExp(STUDIO_PROJECT_NAME_PATTERN);

/** Why a name cannot be used, in words, or undefined when it can. */
export function nameProblem(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === "") return "Give the project a name.";
  if (trimmed.length > STUDIO_PROJECT_LIMITS.name) return `A name is at most ${STUDIO_PROJECT_LIMITS.name} characters.`;
  if (!NAME.test(trimmed)) return "A name starts with a letter or digit, and uses letters, digits, spaces and . _ : - only.";
  return undefined;
}

/** Why a description cannot be used, or undefined. */
export function descriptionProblem(description: string): string | undefined {
  return description.length > STUDIO_PROJECT_LIMITS.description ? `A description is at most ${STUDIO_PROJECT_LIMITS.description} characters.` : undefined;
}

/** What went wrong, from the server's own words when it gave some. */
export const problemWords = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** "12 runs", "1 run", or "No runs yet"; undefined when the server does not count (a caller whose runs are scoped). */
export function runCountWords(project: Pick<StudioTracingProject, "runCount">): string | undefined {
  const count = Object.hasOwn(project, "runCount") ? project.runCount : null;
  if (count === null || count === undefined) return undefined;
  return count === 0 ? "No runs yet" : count === 1 ? "1 run" : `${count} runs`;
}

const countOf = (project: Pick<StudioTracingProject, "runCount">): number | undefined => {
  const count = Object.hasOwn(project, "runCount") ? project.runCount : null;
  return count === null || count === undefined ? undefined : count;
};

/** Beside a run of a deleted project: how long the project can be restored, and what the run is after that. */
export const DELETED_WINDOW_WORDS = "The project can be restored for 10 minutes after it is deleted; after that this run has no project.";

/** The delete confirm, one sentence: the runs are kept and marked with the deleted project's name (the server marks them) while the project can be restored, and have none after that. */
export function deleteConfirmWords(project: Pick<StudioTracingProject, "name" | "runCount">): string {
  const count = countOf(project), { name } = project, mark = `"Was in ${name} (deleted)"`;
  if (count === 0) return `Delete ${name}? It holds no runs.`;
  if (count === 1) return `Delete ${name}? Its 1 run is kept and shows ${mark} for 10 minutes, in which you can undo it; after that it has no project.`;
  return `Delete ${name}? ${count === undefined ? "Its runs" : `Its ${count} runs`} are kept and show ${mark} for 10 minutes, in which you can undo it; after that they have no project.`;
}

/** The notice after a delete; it offers Undo. */
export const deletedWords = (project: Pick<StudioTracingProject, "name">): string => `Deleted the project ${project.name}.`;

/** Whether the notice after a delete offers the Runs page's Deleted project filter: the project held runs, or their count is unknown. */
export const deletedHasRuns = (project: Pick<StudioTracingProject, "runCount">): boolean => countOf(project) !== 0;

/** A moment as a person reads it, in their own zone. */
export function momentWords(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Where a run opens: its conversation when it has one, else its agent's graph with the run selected (router/routes.ts runOpenRoute). */
export function runHref(run: { readonly id: string; readonly threadId: string | null; readonly entryId: string | null }): string | undefined {
  const route = runOpenRoute(run);
  return route === undefined ? undefined : routeHash(route);
}

/** Where a run is put into a project: the Project control in a chat's toolbar above the conversation, or next to Run on a workflow. */
const WHERE = "choose it in Project, in the toolbar above the conversation in a chat, or next to Run on a workflow";
export const JOIN_WORDS = `A run joins one when you send it: ${WHERE}.`;
export const JOIN_EMPTY_WORDS = `Make one, then ${WHERE}, to record your next runs into it.`;
export const PROJECT_RUNS_EMPTY_WORDS = "No runs in this project yet. Choose it when you send a run, then run an agent.";

/**
 * Where a listed run's page is: as `runHref`, and for a run of no agent or workflow of this project (one of an old run file, one
 * that `omega workflow run` made) its own read-only trace, which needs none.
 */
export function runPageHref(run: Parameters<typeof runHref>[0] & { readonly workflowId: string }): string {
  return runHref(run) ?? routeHash({ kind: "entry", entryId: run.workflowId, runId: run.id, view: "trace", xray: 0 });
}
