// A nested run's own saved state, read from the thread's history: one concern. A parent's saved point keeps its direct
// child's saved points, not a grandchild's; the server keeps each nested run's saved points by itself, and the thread's
// history read with `checkpointNs` (`research:deep`) lists them, newest first. This finds the newest one of one run.

import type { StudioHistoryPage } from "@omega/studio-protocol/client";

/** What this needs of the client: one GET. */
export interface HistoryReader { send<T>(method: string, path: string): Promise<T> }

const PAGE = 100, PAGES = 10;
const enc = encodeURIComponent;

/** The state child run `runId` at `namespace` last saved (its steps' full records included); undefined when none was kept. */
export async function storedChildState(api: HistoryReader, threadId: string, namespace: string, runId: string): Promise<Readonly<Record<string, unknown>> | undefined> {
  let before: string | null = null;
  for (let page = 0; page < PAGES; page++) {
    const answer: StudioHistoryPage = await api.send<StudioHistoryPage>("GET",
      `/studio/v1/threads/${enc(threadId)}/history?checkpointNs=${enc(namespace)}&limit=${PAGE}${before === null ? "" : `&before=${enc(before)}`}`);
    const found = answer.items.find((item) => Object.hasOwn(item, "runId") && item.runId === runId);
    const state = found === undefined ? undefined : found.checkpoint.state;
    if (state !== undefined && state !== null && typeof state === "object" && !Array.isArray(state)) return state as Readonly<Record<string, unknown>>;
    if (found !== undefined || answer.before === null || answer.before === "") return undefined;
    before = answer.before;
  }
  return undefined;
}

/** The newest record of step `nodeId` in a saved state's step list. */
export function storedStep(state: Readonly<Record<string, unknown>> | undefined, nodeId: string): Readonly<Record<string, unknown>> | undefined {
  const steps = state !== undefined && Object.hasOwn(state, "steps") ? state.steps : undefined;
  if (!Array.isArray(steps)) return undefined;
  return steps.filter((step): step is Record<string, unknown> => typeof step === "object" && step !== null && !Array.isArray(step)
    && Object.hasOwn(step, "nodeId") && step.nodeId === nodeId).at(-1);
}
