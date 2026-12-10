// One tracing project's page (#/projects/<project>): its name and description, and its runs, newest first, which are the Runs list filtered
// by the project (GET /studio/v1/runs?project=). A row opens the run, on its conversation when it has one. A project that is gone says so.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { StudioClientError, type StudioRunListItem, type StudioTracingProject } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedReason } from "../connection/caller-may.js";
import type { Navigate } from "../router/useRoute.js";
import { CopyButton } from "../connection/CopyButton.js";
import { relativeTime } from "../home/home-model.js";
import { runAssistantWords } from "../presets/assistant-words.js";
import { useEntryNames, useRunAssistants } from "../presets/run-assistants.js";
import { runFallbackTitle, useRunRowTitles } from "../runs/run-title.js";
import { momentWords, PROJECT_RUNS_EMPTY_WORDS, problemWords, runCountWords, runHref } from "./project-words.js";
import { openStudioDrawer } from "../interrupts/drawer-events.js";
import { routeHash } from "../router/routes.js";
import "./projects.css";

/** A project with no runs, for a caller the list refuses running: what he can do here, never "Choose it when you send a run". */
export const PROJECT_RUNS_EMPTY_READER_WORDS = "No runs in this project yet. Runs recorded into it are listed here for you to open.";

const PAGE_SIZE = 50;
const statusWords = (status: string) => status === "" ? "" : status.charAt(0).toUpperCase() + status.slice(1);

type Read = { readonly state: "loading" } | { readonly state: "ready"; readonly project: StudioTracingProject } | { readonly state: "gone" } | { readonly state: "failed"; readonly message: string };

export function ProjectScreen({ projectId }: { readonly projectId: string; readonly navigate: Navigate }): ReactElement {
  const { connection, epoch, gate } = useConnection();
  // A caller the list refuses running is not told to send a run into the project: the empty list says what he can do here.
  const runRefused = refusedReason(connection.info, "run");
  const ready = gate.kind === "ready";
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [rows, setRows] = useState<readonly StudioRunListItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string>();
  const titles = useRunRowTitles(rows);
  const assistants = useRunAssistants(rows), entryNames = useEntryNames();
  const reads = useRef(0), active = useRef(true), heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  const readRuns = (offset: number, append: boolean) => {
    const id = ++reads.current;
    setLoading(true); setProblem(undefined);
    connection.call((api) => api.listRuns({ project: projectId, limit: PAGE_SIZE, offset })).then(
      (page) => {
        if (!active.current || id !== reads.current) return;
        const runs = Object.hasOwn(page, "runs") && Array.isArray(page.runs) ? page.runs : [];
        setRows((shown) => append ? [...shown, ...runs.filter((run) => !shown.some((row) => row.id === run.id))] : runs);
        setNextOffset(Object.hasOwn(page, "nextOffset") && typeof page.nextOffset === "number" ? page.nextOffset : null);
        setTotal(Object.hasOwn(page, "total") && typeof page.total === "number" ? page.total : runs.length);
        setLoading(false);
      },
      (error: unknown) => { if (active.current && id === reads.current) { setProblem(`Couldn't read the runs: ${problemWords(error)}`); setLoading(false); } }
    );
  };
  useEffect(() => {
    if (!ready) return;
    let live = true;
    setRead({ state: "loading" }); setRows([]); setNextOffset(null); setTotal(0);
    connection.call((api) => api.getProject(projectId)).then(
      (project) => { if (live) { setRead({ state: "ready", project }); readRuns(0, false); } },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof StudioClientError && error.status === 404) setRead({ state: "gone" });
        else setRead({ state: "failed", message: problemWords(error) });
      }
    );
    return () => { live = false; };
  }, [connection, epoch, ready, projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const back = <a className="link-button projects-back" href="#/projects" data-testid="project-back">All projects</a>;
  if (read.state === "gone") {
    return <main className="home-page projects-page" data-testid="project-page"><div className="home-column">
      <h1 className="sr-only">Project not found</h1>
      <p className="projects-back-row">{back}</p>
      <p className="problem" role="alert" data-testid="project-missing">This project was not found. It may have been deleted.</p>
    </div></main>;
  }
  const now = Date.now();
  const project = read.state === "ready" ? read.project : undefined;
  const count = project === undefined ? undefined : runCountWords(project);
  return (
    <main className="home-page projects-page" data-testid="project-page" data-state={read.state}>
      <div className="home-column">
        <p className="projects-back-row">{back}</p>
        <h1 ref={heading} tabIndex={-1} className="home-title" data-testid="project-title" title={project?.name}>{project?.name ?? "Project"}</h1>
        {read.state === "loading" && <p className="muted" role="status">Loading the project…</p>}
        {read.state === "failed" && <p className="problem" role="alert">Couldn&apos;t read the project: {read.message}</p>}
        {project !== undefined && project.description !== null && project.description !== "" && <p className="projects-description">{project.description}</p>}
        {project !== undefined && count !== undefined && <p className="quiet projects-facts"><span>{(project.runCount ?? 0) > 0 ? <a href={`#/projects/${encodeURIComponent(project.id)}`}>{count}</a> : count}</span>
          {project.lastRunAt !== null && <span>Last run <time dateTime={project.lastRunAt} title={project.lastRunAt}>{momentWords(project.lastRunAt)}</time></span>}</p>}
        {project !== undefined && (
          <section className="home-section" aria-labelledby="project-runs-title">
            <div className="home-section-head">
              <h2 id="project-runs-title" className="home-section-title">Runs</h2>
            </div>
            {problem !== undefined && <p className="problem" role="alert" data-testid="project-runs-error">{problem}</p>}
            {!loading && problem === undefined && rows.length === 0 && (
              runRefused !== null ? <p className="muted" data-testid="project-runs-empty">{PROJECT_RUNS_EMPTY_READER_WORDS}</p>
                : <p className="muted" data-testid="project-runs-empty">{PROJECT_RUNS_EMPTY_WORDS} <a className="link-button" href="#/" data-testid="project-runs-empty-action">Go to the agents</a></p>
            )}
            {rows.length > 0 && <p className="quiet">Showing {rows.length} of {total}</p>}
            <ul className="projects-list" aria-label="Runs in this project">
              {rows.map((run) => {
                const href = runHref(run), agent = (run.entryId == null ? undefined : entryNames.get(run.entryId)) ?? run.entryId ?? run.workflowId;
                const title = titles.get(run.id) ?? runFallbackTitle(run.id);
                const body = <>
                  <span className="projects-name" data-testid="project-run-title" title={title}>{title}</span>
                  <span className="quiet projects-run-meta">
                    <span data-testid="project-run-agent">{agent}</span>
                    {run.entryId != null && assistants.has(run.id) && <span data-testid="project-run-assistant">{runAssistantWords(assistants.get(run.id), run.entryId, entryNames.get(run.entryId))}</span>}
                    <span data-testid="project-run-status" data-status={run.status}>{statusWords(run.status)}</span>
                    <time data-testid="project-run-time" dateTime={run.createdAt} title={run.createdAt}>{relativeTime(run.createdAt, now)}</time>
                  </span>
                </>;
                return <li key={run.id} className="projects-run" data-testid="project-run" data-run-id={run.id}>
                  {href === undefined ? <button type="button" className="projects-run-link" onClick={() => openStudioDrawer("audit", undefined, run.id, run.threadId ?? null)}>{body}</button> : <a className="projects-run-link" href={href}>{body}</a>}
                  <CopyButton text={run.id} label="Copy run id" testId="project-run-copy" />
                </li>;
              })}
            </ul>
            {loading && problem === undefined && <p className="muted" role="status">Loading runs…</p>}
            {!loading && nextOffset !== null && <button type="button" className="button" data-variant="secondary" data-testid="project-runs-more" onClick={() => readRuns(nextOffset, true)}>Load more</button>}
            <p className="projects-more-link"><a className="link-button" href={routeHash({ kind: "runs", project: projectId })} data-testid="project-show-runs">Show these runs in the runs list</a></p>
          </section>
        )}
      </div>
    </main>
  );
}
