// The page's own name for where you are: the shown branch (fork/fork-name.ts branchName, the name the branch switcher
// uses), the conversation, the agent and the project, then Studio, for the browser tab and the header's crumb. Words
// only: a run's id or the page's key never goes in.

import type { BranchPlace } from "../fork/useBranchNames.js";
import { isRunExecuting, type RunPhase } from "../run/status.js";

/** The product's name, as the header's mark says it (Header.tsx STUDIO_HEADER_NAME; kept here so a mocked header leaves the title whole). */
const STUDIO = "Studio";

/** What the names of a chat's runs are read again for: a run that was added, and a fork that ended (only then is all that its edit changed on record). */
export function namesRefresh(runs: readonly { readonly id: string; readonly relation?: string | undefined; readonly status: RunPhase }[]): string {
  return runs.map((run) => run.relation === "fork" && isRunExecuting(run.status) ? `${run.id} works` : run.id).join("\n");
}

/** The shown run's name, only where its turn has branches (a lone "Original" says nothing). */
export function runCrumb(places: ReadonlyMap<string, BranchPlace>, runId: string | undefined): string | undefined {
  const place = runId === undefined ? undefined : places.get(runId);
  return place !== undefined && place.branches > 1 ? place.name : undefined;
}

/**
 * "Branch 2 · Fork: title changed — Where is my parcel? — Support — support-desk — Studio". What waits for a person comes first
 * ("2 waiting — Support — …"): a tab shows only the start of its title, and a page in the background says it nowhere else.
 */
export function pageTitle(parts: { readonly waiting?: number | undefined; readonly run: string | undefined; readonly thread: string | undefined; readonly entry: string | undefined; readonly project: string | undefined }): string {
  return [parts.waiting === undefined || parts.waiting === 0 ? undefined : `${parts.waiting} waiting`, parts.run, parts.thread, parts.entry, parts.project, STUDIO]
    .filter((part): part is string => part !== undefined && part !== "").join(" — ");
}
