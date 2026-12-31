// The Projects page (#/projects): the tracing projects runs are recorded into, each with its description, run count and last run time.
// A project is made, renamed and deleted here; deleting asks first and says the runs stay (the server marks them with the deleted project),
// and the notice after it offers Undo (POST /studio/v1/projects/{id}/restore) while the server allows it. A server that does not
// count runs (a caller whose runs are scoped) gets no counts. It reads again when the page's key is accepted again. In Studio "project"
// also means the code project, so the words here say "tracing project" where it could be mistaken.

import { onlyLooks } from "../run/reader-words.js";
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { STUDIO_PROJECT_LIMITS, StudioClientError, type StudioTracingProject } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import type { Navigate } from "../router/useRoute.js";
import { deleteConfirmWords, deletedHasRuns, deletedWords, descriptionProblem, JOIN_EMPTY_WORDS, JOIN_WORDS, momentWords, nameProblem, problemWords, runCountWords } from "./project-words.js";
import { activeAccount } from "../connection/account.js";
import { dropKeptProject, dropKeptProjectsNotIn, keepProjectForNextRuns } from "./project-choice-store.js";
import { readAllProjects } from "./read-projects.js";
import "./projects.css";

/** The empty list's line for a caller the list refuses creating projects: what he can do here, never "Make one, then …". */
export const JOIN_EMPTY_READER_WORDS = "When one is made, you can open it here and read the runs recorded into it.";

type Client = Parameters<Parameters<ReturnType<typeof useConnection>["connection"]["call"]>[0]>[0];
/** Restores a deleted project: the client's restoreProject, or the same request by hand on a client that has no such method. */
const restoreOf = (api: Client, id: string): Promise<StudioTracingProject> => {
  const client = api as unknown as { restoreProject?: (id: string) => Promise<StudioTracingProject>; send: (method: string, path: string, body?: unknown) => Promise<StudioTracingProject> };
  return typeof client.restoreProject === "function" ? client.restoreProject(id) : client.send("POST", `/studio/v1/projects/${encodeURIComponent(id)}/restore`, {});
};

type Form = { readonly kind: "new" } | { readonly kind: "rename"; readonly project: StudioTracingProject };
/** A form problem, shown once: under the field it is about, or above the buttons when it is about neither field. */
type Problem = { readonly field: "name" | "description" | "form"; readonly text: string };
/** What the page last did; a new project offers a run into it. */
type Notice = { readonly text: string; readonly startIn?: string; readonly deletedRuns?: boolean; readonly undo?: StudioTracingProject; readonly undoUntil?: string };
type List = { readonly state: "loading" } | { readonly state: "ready"; readonly projects: readonly StudioTracingProject[] } | { readonly state: "failed"; readonly message: string };

export function ProjectsScreen(_props: { readonly navigate: Navigate }): ReactElement {
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  const [list, setList] = useState<List>({ state: "loading" });
  const [form, setForm] = useState<Form>();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [formProblem, setFormProblem] = useState<Problem>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [confirming, setConfirming] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const [deleteProblem, setDeleteProblem] = useState<string>();
  const [restoring, setRestoring] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null), keep = useRef<HTMLButtonElement>(null), heading = useRef<HTMLHeadingElement>(null), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  // Each read is numbered: an answer that arrives after a newer read started is dropped.
  const reads = useRef(0);
  useEffect(() => {
    if (!ready) return;
    const id = ++reads.current, account = activeAccount();
    connection.call((api) => readAllProjects(api)).then(
      (projects) => {
        // A Run choice naming no live project is dropped from this browser, for every agent of the account the list was read under.
        dropKeptProjectsNotIn(projects.map((project) => project.name), account);
        if (active.current && id === reads.current) setList({ state: "ready", projects });
      },
      (error: unknown) => { if (active.current && id === reads.current) setList({ state: "failed", message: problemWords(error) }); }
    );
  }, [connection, epoch, ready]);
  useEffect(() => { if (form !== undefined) nameInput.current?.focus(); }, [form]);
  useEffect(() => { if (confirming !== undefined) keep.current?.focus(); }, [confirming]);
  // Undo goes when the server's restore window ends.
  useEffect(() => {
    const until = notice?.undoUntil === undefined ? NaN : Date.parse(notice.undoUntil);
    if (Number.isNaN(until)) return;
    const timer = setTimeout(() => setNotice((now) => { if (now !== notice || now === undefined) return now; const { undo: _gone, ...rest } = now; return rest; }), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [notice]);

  // What the caller's list (info.caller.may) refuses is off where it shows, with the reason (caller-controls.ts), never offered and then refused.
  const createRefused = refusedReason(connection.info, "projects:create"), renameRefused = refusedReason(connection.info, "projects:update"), deleteRefused = refusedReason(connection.info, "projects:delete");
  const projects = list.state === "ready" ? list.projects : [];
  const openNew = () => { setForm({ kind: "new" }); setName(""); setDescription(""); setFormProblem(undefined); setNotice(undefined); setConfirming(undefined); };
  const openRename = (project: StudioTracingProject) => {
    setForm({ kind: "rename", project }); setName(project.name); setDescription(project.description ?? ""); setFormProblem(undefined); setNotice(undefined); setConfirming(undefined);
  };
  const closeForm = () => { setForm(undefined); setFormProblem(undefined); heading.current?.focus(); };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (form === undefined || saving) return;
    const badName = nameProblem(name), badDescription = descriptionProblem(description);
    if (badName !== undefined) { setFormProblem({ field: "name", text: badName }); return; }
    if (badDescription !== undefined) { setFormProblem({ field: "description", text: badDescription }); return; }
    const chosen = name.trim(), about = description.trim();
    setSaving(true); setFormProblem(undefined);
    try {
      if (form.kind === "new") {
        const made = await connection.call((api) => api.createProject({ name: chosen, ...(about === "" ? {} : { description: about }) }));
        if (!active.current) return;
        setList((now) => now.state === "ready" ? { state: "ready", projects: [made, ...now.projects] } : now);
        setNotice({ text: `Created the project ${made.name}`, startIn: made.name });
      } else {
        const before = form.project;
        const update = { ...(chosen === before.name ? {} : { name: chosen }), ...(about === (before.description ?? "") ? {} : { description: about === "" ? null : about }) };
        const changed = Object.keys(update).length === 0 ? before : await connection.call((api) => api.updateProject(before.id, update));
        if (!active.current) return;
        setList((now) => now.state === "ready" ? { state: "ready", projects: now.projects.map((item) => item.id === changed.id ? changed : item) } : now);
        setNotice(changed === before ? undefined : { text: `Renamed the project to ${changed.name}` });
      }
      setForm(undefined);
      heading.current?.focus();
    } catch (error) {
      // A taken name is the name's problem: it shows under the field.
      // A refusal (403) says the role in the one wording, never the server's bare reason.
      if (active.current) setFormProblem({ field: error instanceof StudioClientError && error.status === 409 ? "name" : "form", text: refusedOnAttempt(error, form.kind === "new" ? "projects:create" : "projects:update", connection.info) ?? problemWords(error) });
    } finally {
      if (active.current) setSaving(false);
    }
  };

  const remove = async (project: StudioTracingProject) => {
    if (deleting) return;
    setDeleting(true); setDeleteProblem(undefined);
    try {
      // The server keeps the runs' tags and marks them with the deleted project, so nothing is kept in this browser; a Run choice naming the
      // project is dropped from it, for every agent of the account.
      const account = activeAccount();
      const receipt = await connection.call((api) => api.deleteProject(project.id));
      dropKeptProject(project, account);
      const until = (receipt as { readonly restoreUntil?: unknown }).restoreUntil;
      if (!active.current) return;
      setList((now) => now.state === "ready" ? { state: "ready", projects: now.projects.filter((item) => item.id !== project.id) } : now);
      setConfirming(undefined);
      setNotice({ text: deletedWords(project), deletedRuns: deletedHasRuns(project), undo: project, ...(typeof until === "string" ? { undoUntil: until } : {}) });
      heading.current?.focus();
    } catch (error) {
      if (active.current) setDeleteProblem(refusedOnAttempt(error, "projects:delete", connection.info) ?? `Couldn't delete the project: ${problemWords(error)}`);
    } finally {
      if (active.current) setDeleting(false);
    }
  };

  const undoDelete = async (project: StudioTracingProject) => {
    if (restoring) return;
    setRestoring(true);
    try {
      const back = await connection.call((api) => restoreOf(api, project.id));
      if (!active.current) return;
      const shown = { ...project, ...back };
      setList((now) => now.state === "ready" ? { state: "ready", projects: [shown, ...now.projects.filter((item) => item.id !== shown.id)] } : now);
      setNotice({ text: `Restored ${shown.name} and its runs.` });
    } catch (error) {
      if (!active.current) return;
      const status = error instanceof StudioClientError ? error.status : undefined;
      // The server decides a restore as the project's delete, so a refusal (403) says the delete's role line.
      const why = status === 409 ? `the name ${project.name} is taken by another project. Rename that one, then try again.`
        : status === 404 ? "the time to restore it has passed." : refusedOnAttempt(error, "projects:delete", connection.info) ?? problemWords(error);
      setNotice((now) => ({ text: `Couldn't undo: ${why}`, ...(status === 409 && now?.undo !== undefined ? { undo: now.undo } : {}) }));
    } finally {
      if (active.current) setRestoring(false);
    }
  };

  // The name is checked as it is typed; nothing is said before the first character.
  const typedProblem = form !== undefined && name !== "" ? nameProblem(name) : undefined;
  const nameShown = typedProblem ?? (formProblem?.field === "name" ? formProblem.text : undefined);
  const descriptionShown = formProblem?.field === "description" ? formProblem.text : undefined;
  const empty = list.state === "ready" && projects.length === 0;
  const newButton = <><button type="button" className="button" data-variant="primary" data-testid="project-new" disabled={createRefused !== null} title={createRefused ?? undefined} onClick={openNew}>New project</button>
    <RefusedNote reason={createRefused} /></>;
  return (
    <main className="home-page projects-page" data-testid="projects-page" data-state={list.state}>
      <div className="home-column">
        <header className="projects-head">
          <div>
            <h1 ref={heading} tabIndex={-1} className="home-title">Projects</h1>
            <p className="muted projects-about">{onlyLooks() ? "Tracing projects group runs, so they can be found together." : <>Tracing projects group the runs you start, so you can find them together. {JOIN_WORDS}</>}</p>
          </div>
          {!empty && form === undefined && list.state !== "failed" && <div>{newButton}</div>}
        </header>
        {notice !== undefined && (
          <p className="muted" role="status" data-testid="projects-notice">{notice.text}
            {notice.startIn !== undefined && <>{" "}<a className="link-button" href="#/" data-testid="project-start-run" onClick={() => { if (notice.startIn !== undefined) keepProjectForNextRuns(notice.startIn); }}>Start a run in this project</a></>}
            {notice.undo !== undefined && <>{" "}<button type="button" className="link-button" data-testid="project-undo-delete" disabled={restoring}
              onClick={() => { if (notice.undo !== undefined) void undoDelete(notice.undo); }}>{restoring ? "Restoring…" : "Undo"}</button></>}
            {notice.deletedRuns === true && <>{" "}<a className="link-button" href="#/runs?project=deleted" data-testid="projects-deleted-runs">Show them in Runs</a></>}
          </p>
        )}
        {form !== undefined && (
          <form className="projects-form" data-testid="project-form" aria-label={form.kind === "new" ? "New project" : `Rename ${form.project.name}`} onSubmit={(event) => { void save(event); }}>
            <label className="field">Name
              <input ref={nameInput} className="filter" data-testid="project-name" value={name} maxLength={STUDIO_PROJECT_LIMITS.name} disabled={saving}
                aria-invalid={nameShown !== undefined} aria-describedby={nameShown === undefined ? "project-form-hint" : "project-name-problem"} autoComplete="off" onChange={(event) => { setName(event.target.value); setFormProblem(undefined); }} />
              {/* The hint gives way to the name's problem, so the rule is on screen once. */}
              {nameShown === undefined
                ? <span id="project-form-hint" className="field-about">Unique among your projects. A name starts with a letter or digit, then letters, digits, spaces and <span className="nowrap">. _ : -</span></span>
                : <span id="project-name-problem" className="form-problem" role={typedProblem === undefined ? "alert" : "status"} data-testid="project-name-problem">{nameShown}</span>}
            </label>
            <label className="field"><span>Description <span className="field-optional">(optional)</span></span>
              <textarea className="filter" data-testid="project-description" rows={2} value={description} maxLength={STUDIO_PROJECT_LIMITS.description} disabled={saving}
                aria-invalid={descriptionShown !== undefined} {...(descriptionShown === undefined ? {} : { "aria-describedby": "project-description-problem" })}
                onChange={(event) => { setDescription(event.target.value); setFormProblem(undefined); }} />
              {descriptionShown !== undefined && <span id="project-description-problem" className="form-problem" role="alert" data-testid="project-description-problem">{descriptionShown}</span>}
            </label>
            {formProblem?.field === "form" && <p className="form-problem" role="alert" data-testid="project-form-problem">{formProblem.text}</p>}
            <div className="sheet-actions">
              <button type="submit" className="button" data-variant="primary" data-testid="project-save" disabled={saving}>{saving ? "Saving…" : form.kind === "new" ? "Create project" : "Save"}</button>
              <button type="button" className="button" data-variant="secondary" data-testid="project-cancel" disabled={saving} onClick={closeForm}>Cancel</button>
            </div>
          </form>
        )}
        {list.state === "loading" && <p className="muted" role="status" data-testid="projects-loading">Loading projects…</p>}
        {list.state === "failed" && <p className="problem" role="alert" data-testid="projects-error">Couldn&apos;t read the projects: {list.message}</p>}
        {empty && form === undefined && (
          <section className="projects-empty" data-testid="projects-empty" aria-label="No projects">
            <p>No tracing projects yet.</p>
            {createRefused === null ? <p className="muted">{JOIN_EMPTY_WORDS}</p>
              : <p className="muted" data-testid="projects-empty-reader">{JOIN_EMPTY_READER_WORDS}</p>}
            {newButton}
          </section>
        )}
        {projects.length > 0 && (
          <ul className="projects-list" aria-label="Projects">
            {projects.map((project) => {
              const count = runCountWords(project);
              return (
                <li key={project.id} className="projects-item" data-testid="project-row" data-project-id={project.id}>
                  <div className="projects-main">
                    <a className="projects-name" href={`#/projects/${encodeURIComponent(project.id)}`} data-testid="project-link">{project.name}</a>
                    {project.description !== null && project.description !== "" && <p className="projects-description">{project.description}</p>}
                    <p className="quiet projects-facts">
                      {count !== undefined && <span data-testid="project-count">{(project.runCount ?? 0) > 0 ? <a href={`#/projects/${encodeURIComponent(project.id)}`}>{count}</a> : count}</span>}
                      {project.lastRunAt !== null && <span>Last run <time dateTime={project.lastRunAt} title={project.lastRunAt}>{momentWords(project.lastRunAt)}</time></span>}
                    </p>
                  </div>
                  <div className="projects-actions">
                    <button type="button" className="link-button" data-testid="project-rename" aria-label={`Rename ${project.name}`} disabled={renameRefused !== null} title={renameRefused ?? undefined} onClick={() => openRename(project)}>Rename</button>
                    <RefusedNote reason={renameRefused} />
                    <button type="button" className="link-button" data-testid="project-delete" aria-label={`Delete ${project.name}`} disabled={deleteRefused !== null} title={deleteRefused ?? undefined}
                      onClick={() => { setConfirming(project.id); setDeleteProblem(undefined); setNotice(undefined); }}>Delete</button>
                    <RefusedNote reason={deleteRefused} />
                  </div>
                  {confirming === project.id && (
                    <div className="projects-confirm" role="alertdialog" aria-label={`Delete ${project.name}`} data-testid="project-delete-confirm">
                      <p className="sheet-text">{deleteConfirmWords(project)}</p>
                      {deleteProblem !== undefined && <p className="form-problem" role="alert">{deleteProblem}</p>}
                      <div className="sheet-actions">
                        {deleting ? <span className="muted" role="status">Deleting…</span> : <>
                          <button type="button" className="button" data-variant="danger" data-testid="project-delete-yes" onClick={() => { void remove(project); }}>Delete project</button>
                          <button ref={keep} type="button" className="button" data-variant="secondary" data-testid="project-delete-keep"
                            onClick={() => { setConfirming(undefined); setDeleteProblem(undefined); }}>Keep it</button>
                        </>}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </main>
  );
}
