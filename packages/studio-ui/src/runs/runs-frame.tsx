// The Runs sheet's frame (app/chunk-frame.tsx), its filters and its loading line, in the page's initial load: the
// chunk's loading shell (runs/runs-menu.ts) and the loaded sheet (RunsSheet.tsx) both render them, so the sheet opens in
// the frame its shell shows.

import type { ChunkShellState } from "../app/lazy-chunk.js";
import type { ReactElement, ReactNode, RefObject } from "react";
import { SheetFrame, chunkLine } from "../app/chunk-frame.js";
import { RUN_STATUSES, type RunsFilter } from "../router/routes.js";

export const RUNS_LOADING = "Loading runs…";
/** Special project filters that are not tracing project IDs. */
export const NO_PROJECT = "none", DELETED_PROJECT = "deleted";
const NOT_FOUND = "Project not found";
export const statusWords = (status: string): string => status === "" ? "" : status === "cancelled" ? "Stopped" : status.charAt(0).toUpperCase() + status.slice(1).replace(",", " or ");

export function runsHeading(project: string, projectName?: string, missing?: boolean): { readonly title: string; readonly description: string } {
  if (project === NO_PROJECT) return { title: "Runs with no project", description: "Runs with no tracing project, newest first. Runs of a deleted project are under Deleted project instead." };
  if (project === DELETED_PROJECT) return { title: "Runs from deleted projects", description: "Runs whose tracing project was deleted, newest first. Each shows the project it was in. A deleted project can be restored for 10 minutes; after that its runs have no project and are under No project." };
  if (missing === true) return { title: NOT_FOUND, description: "This tracing project is not among the projects you can see: it may have been deleted, or the link may be mistyped. Clear the filter to see every run." };
  return { title: project !== "" && projectName !== undefined ? `Runs in ${projectName}` : "Runs",
    description: project === "" ? "Every run, newest first, including runs started without a chat." : "The runs recorded in this tracing project, newest first." };
}

export function RunsFrame(props: {
  readonly close: () => void; readonly busy: boolean; readonly children?: ReactNode; readonly retry?: ChunkShellState["retry"];
  readonly title: string; readonly description: string;
  readonly rootRef?: RefObject<HTMLDivElement>; readonly headingRef?: RefObject<HTMLHeadingElement>;
}): ReactElement {
  return <SheetFrame titleId="runs-title" testId="runs-sheet" className="runs-sheet" contentClassName="runs-content" closeTestId="runs-close" {...props} />;
}

/** The box that More filters opens (RunsMoreFilters.tsx). */
export const MORE_FILTERS_ID = "runs-more-fields";

/** The shell renders the same filters as the sheet, disabled while its code loads. */
export function RunsFilters({ status, project, projects = [], projectName, missing, choose, more = false, onMore, moreRef }: Pick<RunsFilter, "status" | "project"> & {
  readonly projects?: readonly { readonly id: string; readonly name: string }[];
  readonly projectName?: string | undefined;
  readonly missing?: boolean;
  readonly choose?: (change: Partial<RunsFilter>) => void;
  /** Whether the other filters are open under these, and what opens and closes them. */
  readonly more?: boolean;
  readonly onMore?: () => void;
  readonly moreRef?: RefObject<HTMLButtonElement>;
}): ReactElement {
  const chip = project === NO_PROJECT ? "No project" : project === DELETED_PROJECT ? "Deleted project" : projectName ?? "…";
  return <div className="runs-filters">
    <label className="runs-filter">Status
      <select className="runs-filter-control" data-testid="runs-status" value={status} disabled={choose === undefined}
        onChange={(event) => choose?.({ status: event.target.value })}>
        <option value="">All</option>
        {RUN_STATUSES.map((value) => <option key={value} value={value}>{statusWords(value)}</option>)}
      </select></label>
    <label className="runs-filter">Project
      <select className="runs-filter-control" data-testid="runs-project" value={project} disabled={choose === undefined}
        onChange={(event) => choose?.({ project: event.target.value })}>
        <option value="">All projects</option>
        {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        {missing === true && <option value={project}>{NOT_FOUND}</option>}
        <option value={NO_PROJECT}>No project</option>
        <option value={DELETED_PROJECT}>Deleted project</option>
      </select></label>
    {project !== "" && <p className="runs-chip" data-testid="runs-project-chip">{missing === true ? NOT_FOUND : `Project: ${chip}`}
      <button type="button" className="runs-chip-clear" data-testid="runs-project-chip-clear" aria-label="Remove the project filter"
        title="Show every run" disabled={choose === undefined} onClick={() => choose?.({ project: "" })}>×</button></p>}
    <button ref={moreRef} type="button" className="link-button runs-more-toggle" data-testid="runs-more-filters" aria-expanded={more} aria-controls={more ? MORE_FILTERS_ID : undefined}
      disabled={onMore === undefined} onClick={onMore}>{more ? "Fewer filters" : "More filters"}</button>
  </div>;
}

export const RunsLine = ({ text }: { readonly text: string }): ReactElement => <p className="muted" role="status">{text}</p>;

/** What the Runs sheet shows while its chunk is held: its first frame, before any run is read. */
export function RunsShell({ close, failed, retry, project = "" }: { readonly close: () => void; readonly project?: string } & ChunkShellState): ReactElement {
  return <RunsFrame close={close} busy={!failed} retry={retry} {...runsHeading(project)}>
    <RunsFilters status="" project={project} />
    <ul className="runs-list" aria-label="Runs" />
    <RunsLine text={chunkLine("Runs", RUNS_LOADING, failed, retry)} />
  </RunsFrame>;
}
