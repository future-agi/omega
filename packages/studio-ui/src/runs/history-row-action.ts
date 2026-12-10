// A Runs row's History item, one concern: a run on a chat opens that chat's checkpoint History (the same History as the
// map's History choice and the turn's ⋯); a run with no chat has none, so its menu offers no such item.

import { askHistory } from "../app/history-ask.js";
import { routeHash, runOpenRoute } from "../router/routes.js";
import type { RunRowAction } from "./RunsSheet.js";

interface RowRun {
  readonly id: string;
  readonly threadId: string | null;
  readonly entryId: string | null;
}

export function historyRowAction(run: RowRun, select: () => void): RunRowAction | undefined {
  if (run.threadId === null || run.threadId === "") return undefined;
  return { id: "history", label: "History", testId: "runs-history", select };
}

/** Goes to the run's chat in its Graph view, the map beside its turns, and asks that page to open History. */
export function openRunHistory(run: RowRun): void {
  const route = runOpenRoute(run);
  if (route === undefined || run.threadId === null) return;
  askHistory(run.threadId, run.id);
  location.hash = routeHash({ ...route, view: "graph" });
}
