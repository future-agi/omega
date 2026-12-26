import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import type { StudioCronList, StudioCronView } from "@omega/studio-protocol";
import type { StudioCallerAbility, StudioClient, StudioInfo, StudioRunListItem, StudioRunListPage } from "@omega/studio-protocol/client";
import { StudioClientError } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedActionOnAttempt, refusedOnAttempt, refusedReason, roleCant, useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { SheetClose } from "../app/chunk-frame.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { projectOwnerFor } from "../app/project-owner.js";
import { scheduleFocus, takeScheduleFocus, useOpenedFromPopover } from "../app/header-actions.js";
import { When } from "../app/when-words.js";
import { routeHash, runOpenRoute } from "../router/routes.js";
import { runStatusLook } from "../run/status.js";

type Form = { schedule: string; timezone: string; entry: string; input: string; newThread: boolean };
type Ui = {
  scope: object; crons: readonly StudioCronView[] | null; limit: number; error: string | null; notice: string | null; busy: boolean;
  create: { key: string; form: Form } | null; edit: { id: string; form: Form } | null; confirm: string | null;
};
const DEFAULT_LIMIT = 50;
/** How many of a schedule's newest runs its Recent runs lists. */
const RECENT_RUNS = 5;
/** Said beside Last firing, and after Run now: a manual run is not one of the schedule's firings. */
export const RUN_NOW_NOT_A_FIRING = "Run now does not count as a scheduled firing.";
type Agent = { readonly id: string; readonly label: string; readonly default: boolean };
type RecentRuns = { readonly runs: readonly StudioRunListItem[] } | "reading" | "unavailable";

function localZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

/**
 * The abilities a schedule's Run now needs, in the order the server asks them: its route (POST /studio/v1/crons/{id}/run, runCron) is
 * decided as the schedule's update (runs:update, the `crons:update` ability), then the run it would start is asked as that run is: a
 * schedule with no thread starts a background run (`runs:create`), one on a thread starts a run there (`run`), and one that starts a new
 * chat each time also starts a chat (`threads:create`, then `run`). The first one the caller's list refuses is the reason.
 */
export function runNowAbilities(cron: StudioCronView): readonly StudioCallerAbility[] {
  const start: StudioCallerAbility[] = cron.threadId === null ? ["runs:create"] : ["run"];
  if (Object.hasOwn(cron, "newThread") && cron.newThread === true) start.push("threads:create", "run");
  return [...new Set<StudioCallerAbility>(["crons:update", ...start])];
}
/** Run now's action, said when the run the schedule would start is what the role is refused (not the schedule's update). */
export const RUN_NOW_START_ACTION = "start this schedule's run";

/**
 * The abilities Save changes needs when the edit touches the saved run request (its input): the server's update (updateCron) then asks
 * the run the schedule would start as Run now does (runNowAbilities), and for a schedule that starts a new chat each time and
 * deletes it once the run completes, deleting that chat (`threads:delete`). An edit of the schedule or timezone alone needs
 * `crons:update` only.
 */
export function saveRunAbilities(cron: StudioCronView): readonly StudioCallerAbility[] {
  const deletes = Object.hasOwn(cron, "newThread") && cron.newThread === true && Object.hasOwn(cron, "onRunCompleted") && cron.onRunCompleted === "delete";
  return deletes ? [...runNowAbilities(cron), "threads:delete"] : runNowAbilities(cron);
}

/** What a 403 is said as: an ability's own line, or an action in words with the ability whose refusal decides the voice. */
type ScheduleRefusalKind = "create" | "change" | StudioCallerAbility | { readonly action: string; readonly ability: StudioCallerAbility };

/**
 * A refused change in words; a 403 in the role's words (caller-may.ts): "Your role can't make schedules" for a new one, and for a
 * schedule's own Pause, Resume, Edit, Run now or Delete the line of the ability that decides it (`crons:update`, `crons:delete`, or
 * the refused one Run now needs). "change" is a change no ability of its own names: "Your role can't change schedules".
 */
export function scheduleRefusal(error: unknown, info: StudioInfo | undefined, kind: ScheduleRefusalKind): { text: string; missing: boolean } {
  const role = kind === "create" ? refusedOnAttempt(error, "crons:create", info)
    : kind === "change" ? refusedActionOnAttempt(error, "change schedules", info, "crons:create")
      : typeof kind === "string" ? refusedOnAttempt(error, kind, info) : refusedActionOnAttempt(error, kind.action, info, kind.ability);
  if (role !== undefined) return { text: role, missing: false };
  if (error instanceof StudioClientError) {
    // A new schedule cannot be gone: what the server did not find, or could not read, is the agent it names.
    if (kind === "create" && Object.hasOwn(error, "code") && error.code === "entry_not_found") return { text: "This project has no agent with that id. Nothing was added.", missing: false };
    if (kind === "create" && Object.hasOwn(error, "status") && (error.status === 400 || error.status === 422)) return { text: `Nothing was added: ${error.message}`, missing: false };
    if (Object.hasOwn(error, "code") && (error.code === "invalid_cron" || error.code === "cron_limit")) return { text: error.message, missing: false };
    if (Object.hasOwn(error, "status") && error.status === 404) return { text: "This schedule no longer exists.", missing: true };
  }
  return { text: "The change was not saved. Press Refresh and try again.", missing: false };
}

export function SchedulesPanel({ close }: { close: () => void }): ReactElement {
  const { connection, epoch } = useConnection();
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api);
  const project = projectOwnerFor(connection);
  const scope = useMemo(() => ({ epoch: connection.epoch, request: undefined as Promise<StudioCronList> | undefined, reads: -1 }),
    [connection, api, epoch, project]);
  const [reads, setReads] = useState(0);
  const [stored, setStored] = useState<Ui | null>(null);
  const mounted = useRef(true);
  const root = useRef<HTMLDivElement>(null), closeButton = useRef<HTMLButtonElement>(null);
  useModalFocus(root, close);
  // The schedule a run's "Schedule:" link asked for (openSchedule): marked and brought into view, when the dialog opens or while it is open.
  const [focused, setFocused] = useState<string | undefined>(() => scheduleFocus());
  useEffect(() => { takeScheduleFocus(); }, []);
  useOpenedFromPopover("schedules", () => { const id = takeScheduleFocus(); if (id !== undefined) setFocused(id); });
  // The project's agents, read when a new schedule is made: one is chosen from the list. Where they cannot be read, its id is typed.
  const [agents, setAgents] = useState<readonly Agent[] | undefined>();
  // Each schedule's Recent runs, read only when asked (GET /studio/v1/runs?cron=<id>): opening the dialog reads the schedules alone.
  const [recent, setRecent] = useState<Readonly<Record<string, RecentRuns>>>({});
  // StrictMode runs mount, cleanup, mount: a remount must restore the flag its cleanup cleared.
  useEffect(() => { mounted.current = true; closeButton.current?.focus(); return () => { mounted.current = false; }; }, []);
  const fresh = (): Ui => ({ scope, crons: null, limit: DEFAULT_LIMIT, error: null, notice: null, busy: false, create: null, edit: null, confirm: null });
  const ui: Ui | null = stored !== null && Object.hasOwn(stored, "scope") && stored.scope === scope ? stored : null;
  const patch = (change: Partial<Ui>) => setStored((before) => ({ ...(before !== null && before.scope === scope ? before : fresh()), ...change }));
  // The same fence as the list read: the connection, API, epoch and project must still be the ones this panel opened on.
  const active = () => mounted.current && connection.api === api && connection.epoch === scope.epoch && connection.gate.kind === "ready"
    && projectOwnerFor(connection) === project;
  useEffect(() => {
    let live = true;
    const still = () => live && active();
    // Replaying an effect observes the same read; a new panel, connection or Refresh gets a fresh one.
    if (scope.request === undefined || scope.reads !== reads) {
      scope.reads = reads;
      scope.request = connection.call((client) => {
        if (client !== api) throw new Error("Schedules connection changed");
        return client.send<StudioCronList>("GET", "/studio/v1/crons");
      });
    }
    void scope.request.then((list) => {
      if (!Object.hasOwn(list, "crons") || !Array.isArray(list.crons)) throw new Error("Schedules unavailable");
      const limit = Object.hasOwn(list, "limit") && typeof list.limit === "number" ? list.limit : DEFAULT_LIMIT;
      if (still()) patch({ crons: list.crons, limit, error: null });
    }).catch((error: unknown) => {
      if (still()) patch({ crons: null, error: refusedActionOnAttempt(error, "read schedules", connection.info, "crons:create") ?? "Schedules are unavailable here. Press Refresh to try again." });
    });
    return () => { live = false; };
  }, [scope, reads]);
  // The runs that are listed are read again too: one that said Running can have ended.
  const refresh = () => { setReads((count) => count + 1); setRecent({}); };
  useEffect(() => {
    if (focused === undefined || root.current === null || typeof root.current.querySelectorAll !== "function") return;
    const row = [...root.current.querySelectorAll<HTMLElement>("[data-cron-id]")].find((item) => item.getAttribute("data-cron-id") === focused);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [focused, ui?.crons]);
  const readRecent = (cron: StudioCronView) => {
    if (Object.hasOwn(recent, cron.id) && recent[cron.id] !== "unavailable") { setRecent((before) => without(before, cron.id)); return; }
    setRecent((before) => ({ ...before, [cron.id]: "reading" }));
    void connection.call((client) => client.send<StudioRunListPage>("GET", `/studio/v1/runs?cron=${encodeURIComponent(cron.id)}&limit=${RECENT_RUNS}`)).then(
      (page) => { if (mounted.current) setRecent((before) => ({ ...before, [cron.id]: { runs: Array.isArray(page.runs) ? page.runs : [] } })); },
      () => { if (mounted.current) setRecent((before) => ({ ...before, [cron.id]: "unavailable" })); });
  };
  const mutate = (send: (client: StudioClient) => Promise<unknown>, done: string, reload: boolean, after: Partial<Ui> | undefined,
    kind: ScheduleRefusalKind) => {
    patch({ busy: true, notice: null });
    void connection.call((client) => {
      if (client !== api) throw new Error("Schedules connection changed");
      return send(client);
    }).then(() => {
      if (!active()) return;
      patch({ busy: false, notice: done, create: null, edit: null, confirm: null, ...after });
      if (reload) refresh();
    }).catch((error: unknown) => {
      if (!active()) return;
      const shown = scheduleRefusal(error, connection.info, kind);
      patch({ busy: false, notice: shown.text });
      if (shown.missing) refresh();
    });
  };
  const crons = ui?.crons;
  const busy = ui?.busy === true;
  // New schedule is off, with the reason, for a caller the server's list refuses making schedules; each schedule's Pause or Resume,
  // Edit and Save changes for one it refuses changing them (the schedule's PATCH; Save of a new input also for one it refuses the run the
  // schedule would start, saveRunAbilities), its Run now for one it refuses that route or the run
  // the schedule would start (runNowAbilities), and its Delete for one it refuses deleting them. Each is off up front with its reason
  // on its own line under it (the one refused-control pattern), so a viewer is never offered a click the server then refuses.
  const createRefused = useCallerRefusal("crons:create");
  const updateRefused = useCallerRefusal("crons:update");
  const deleteRefused = useCallerRefusal("crons:delete");
  // Run now's reason: the schedule's own update line when that is refused, else "Your role can't start this schedule's run" when the
  // run it would start is (the start abilities' own lines name other controls, such as Run several). A 403 is said the same way.
  // Save changes of an edit that touches the run (its input) is said the same way over saveRunAbilities.
  const runNowRefusal = (cron: StudioCronView, abilities = runNowAbilities(cron)): { kind: ScheduleRefusalKind; reason: string | null } => {
    for (const ability of abilities) {
      const reason = refusedReason(connection.info, ability);
      if (reason === null) continue;
      return ability === "crons:update" ? { kind: ability, reason } : { kind: { action: RUN_NOW_START_ACTION, ability }, reason: roleCant(RUN_NOW_START_ACTION) };
    }
    return { kind: "crons:update", reason: null };
  };
  const change = (kind: "create" | "edit", name: keyof Form, value: string | boolean) => setStored((before) => {
    const base = before !== null && before.scope === scope ? before : fresh();
    const open = base[kind];
    return open === null ? base : { ...base, [kind]: { ...open, form: { ...open.form, [name]: value } } };
  });
  const openCreate = () => {
    patch({ notice: null, edit: null, confirm: null,
      create: { key: crypto.randomUUID(), form: { schedule: "", timezone: localZone(), entry: "", input: "{}", newThread: false } } });
    void connection.call((client) => client.entries()).then(({ entries }) => {
      if (active()) setAgents(entries.filter((entry) => entry.runnable).map(({ id, label, default: first }) => ({ id, label, default: first })));
    }).catch(() => undefined);
  };
  const addSchedule = () => {
    const open = ui?.create;
    if (!open) return;
    let input: unknown;
    try { input = JSON.parse(open.form.input); } catch { patch({ notice: "Input must be valid JSON." }); return; }
    const form = open.form;
    mutate((client) => client.send("POST", "/studio/v1/crons", {
      schedule: form.schedule, timezone: form.timezone, input,
      ...(form.entry.trim() ? { entry: form.entry.trim() } : {}), ...(form.newThread ? { newThread: true } : {})
    }, { "idempotency-key": open.key }), "Schedule added.", true, undefined, "create");
  };
  const openEdit = (cron: StudioCronView) => patch({ notice: null, create: null, confirm: null,
    edit: { id: cron.id, form: { schedule: cron.schedule, timezone: cron.timezone, entry: "", input: "", newThread: false } } });
  const saveEdit = (cron: StudioCronView) => {
    const open = ui?.edit;
    if (!open) return;
    const form = open.form, update: Record<string, unknown> = {};
    if (form.schedule !== cron.schedule) update.schedule = form.schedule;
    if (form.timezone !== cron.timezone) update.timezone = form.timezone;
    if (form.input.trim() !== "") {
      try { update.input = JSON.parse(form.input); } catch { patch({ notice: "Input must be valid JSON." }); return; }
    }
    if (Object.keys(update).length === 0) { patch({ edit: null, notice: null }); return; }
    // An edit of the input is also the run's start on the server, so its 403 is said as Save's refusal over saveRunAbilities.
    const kind = Object.hasOwn(update, "input") ? runNowRefusal(cron, saveRunAbilities(cron)).kind : "crons:update";
    mutate((client) => client.send("PATCH", `/studio/v1/crons/${encodeURIComponent(cron.id)}`, update), "Schedule saved.", true, undefined, kind);
  };
  const limit = ui?.limit ?? DEFAULT_LIMIT;
  /** A schedule's button in the one refused-control pattern: off with data-refused and its reason as a title and as a line of its own under it. */
  const refusable = (testId: string, variant: "button" | "secondary", reason: string | null, onClick: () => void, label: string) =>
    <span className="refused-control"><button type="button" className="button" data-testid={testId} data-variant={variant === "secondary" ? "secondary" : undefined}
      disabled={reason !== null} data-refused={reason !== null ? "true" : undefined} title={reason ?? undefined} onClick={onClick}>{label}</button>
    <RefusedNote reason={reason} className="refused-line" /></span>;
  const field = (kind: "create" | "edit", form: Form, name: "schedule" | "timezone" | "entry", label: string, hint?: string) => <p>
    <label>{label}<input type="text" name={name} value={form[name]} onChange={(event) => change(kind, name, event.currentTarget.value)} /></label>
    {hint && <span className="muted"> {hint}</span>}
  </p>;
  const inputField = (kind: "create" | "edit", form: Form, hint: string) => <p>
    <label>Input<textarea name="input" value={form.input} onChange={(event) => change(kind, "input", event.currentTarget.value)} /></label>
    <span className="muted"> {hint}</span>
  </p>;
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet" role="dialog" aria-modal="true" aria-labelledby="schedules-title"
      style={{ maxHeight: "calc(100dvh - 32px)", overflowY: "auto", boxSizing: "border-box" }}
      onKeyDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <header className="sheet-head"><h2 id="schedules-title" className="panel-title">Schedules</h2>
        <SheetClose label="Close" close={close} buttonRef={closeButton} /></header>
      <p className="muted">Each schedule starts a background run of an agent at the times it names.</p>
      {ui === null ? <p role="status">Reading schedules…</p>
        : ui.error !== null ? <p role="status">{ui.error}</p>
        : crons?.length === 0 ? <p role="status">No schedules are visible to this connection.</p> : null}
      {ui !== null && ui.notice !== null && <p role="status">{ui.notice}</p>}
      {busy && <p role="status">Saving…</p>}
      {crons && !busy && ui.create === null && (crons.length < limit
        ? <p><span className="refused-control"><button type="button" className="button" data-testid="schedule-new" disabled={createRefused !== null}
          data-refused={createRefused !== null ? "true" : undefined} title={createRefused ?? undefined}
          onClick={openCreate}>New schedule</button><RefusedNote reason={createRefused} className="refused-line" /></span></p>
        : <p>This deployment has its limit of {limit} schedules. Delete one to add another.</p>)}
      {crons && ui.create !== null && <div>
        {field("create", ui.create.form, "schedule", "Schedule", "Five fields (minute hour day-of-month month day-of-week), or @hourly, @daily, @weekly, @monthly.")}
        {field("create", ui.create.form, "timezone", "Timezone")}
        {agents === undefined || agents.length === 0
          ? field("create", ui.create.form, "entry", "Agent", "Its id; leave empty for the project's default agent.")
          : <p><label>Agent<select className="select" name="entry" value={ui.create.form.entry} onChange={(event) => change("create", "entry", event.currentTarget.value)}>
            {agentChoices(agents).map(({ id, words }) => <option key={id} value={id}>{words}</option>)}</select></label></p>}
        {inputField("create", ui.create.form, "JSON the run starts with.")}
        <p><label><input type="checkbox" name="newThread" checked={ui.create.form.newThread}
          onChange={(event) => change("create", "newThread", event.currentTarget.checked === true)} />Start a new chat for each run</label></p>
        {!busy && <>
          <button type="button" className="button" onClick={addSchedule}>Add schedule</button>
          <button type="button" className="button" data-variant="secondary" onClick={() => patch({ create: null })}>Cancel</button>
        </>}
      </div>}
      {crons && crons.length > 0 && <ul>{crons.map((cron) => <li key={cron.id} data-cron-id={cron.id} data-focused={focused === cron.id ? "true" : undefined}
        style={focused === cron.id ? { outline: "2px solid var(--primary)", outlineOffset: 4, borderRadius: 4 } : undefined}>
        <h3>{cron.entry}</h3>
        <dl>
          <dt>Schedule</dt><dd><code>{cron.schedule}</code></dd>
          <dt>Timezone</dt><dd>{cron.timezone}</dd>
          <dt>Entry</dt><dd>{cron.entry}</dd>
          <dt>Next firing</dt><dd>{cron.paused ? "Paused" : <><Moment at={cron.nextRunAt} />{thereWords(cron.nextRunAt, cron.timezone)}</>}</dd>
          <dt>Last firing</dt><dd><Moment at={cron.lastRunAt} /><span className="muted"> {RUN_NOW_NOT_A_FIRING}</span></dd>
          <dt>Last skipped time</dt><dd><Moment at={cron.lastSkippedAt} /></dd>
          {cron.threadId !== null && <><dt>Chat</dt><dd>
            <a href={routeHash({ kind: "thread", threadId: cron.threadId, runId: undefined, xray: 0 })} title={cron.threadId} onClick={close}>Open chat</a></dd></>}
          {cron.lastRunId !== null && <><dt>Last run</dt><dd><LastRun cron={cron} runId={cron.lastRunId} close={close} /></dd></>}
        </dl>
        <p><button type="button" className="link-button" data-testid="schedule-recent-runs" aria-expanded={Object.hasOwn(recent, cron.id)}
          onClick={() => readRecent(cron)}>Recent runs</button></p>
        {Object.hasOwn(recent, cron.id) && <RecentRunsList shown={recent[cron.id]!} close={close} />}
        {ui.edit?.id === cron.id && <div>
          {field("edit", ui.edit.form, "schedule", "Schedule")}
          {field("edit", ui.edit.form, "timezone", "Timezone")}
          {inputField("edit", ui.edit.form, "Leave empty to keep the saved input; anything here replaces it.")}
          {!busy && <>
            {refusable("schedule-save", "button", ui.edit.form.input.trim() === "" ? updateRefused : runNowRefusal(cron, saveRunAbilities(cron)).reason,
              () => saveEdit(cron), "Save changes")}
            <button type="button" className="button" data-variant="secondary" onClick={() => patch({ edit: null })}>Cancel</button>
          </>}
        </div>}
        {ui.confirm === cron.id && <p>Delete this schedule? Runs it already started are kept.</p>}
        {!busy && ui.edit === null && (ui.confirm === cron.id ? <>
          {refusable("schedule-delete-confirm", "button", deleteRefused,
            () => mutate((client) => client.send("DELETE", `/studio/v1/crons/${encodeURIComponent(cron.id)}`), "Schedule deleted.", true, undefined, "crons:delete"),
            "Delete schedule")}
          <button type="button" className="button" data-variant="secondary" onClick={() => patch({ confirm: null })}>Keep schedule</button>
        </> : <>
          {refusable("schedule-pause", "secondary", updateRefused,
            () => mutate((client) => client.send("PATCH", `/studio/v1/crons/${encodeURIComponent(cron.id)}`, { paused: !cron.paused }),
              cron.paused ? "Schedule resumed." : "Schedule paused.", true, undefined, "crons:update"), cron.paused ? "Resume" : "Pause")}
          {!(Object.hasOwn(cron, "newThread") && cron.newThread === true && Object.hasOwn(cron, "onRunCompleted") && cron.onRunCompleted === "delete") && (() => {
            const runNow = runNowRefusal(cron);
            return refusable("schedule-run-now", "secondary", runNow.reason,
              () => mutate((client) => client.send("POST", `/studio/v1/crons/${encodeURIComponent(cron.id)}/run`, {}, { "idempotency-key": crypto.randomUUID() }),
                `Run started. ${RUN_NOW_NOT_A_FIRING}`, false, undefined, runNow.kind), "Run now");
          })()}
          {refusable("schedule-edit", "secondary", updateRefused, () => openEdit(cron), "Edit")}
          {refusable("schedule-delete", "secondary", deleteRefused, () => patch({ notice: null, create: null, edit: null, confirm: cron.id }), "Delete")}
        </>)}
      </li>)}</ul>}
      <div className="sheet-actions">
        <button type="button" className="button" data-variant="secondary" onClick={refresh}>Refresh</button>
      </div>
    </div>
  </div>;
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

/** What can be chosen for a new schedule: the project's default agent first, then every agent by its name, with its id where two share one. */
export function agentChoices(agents: readonly Agent[]): readonly { readonly id: string; readonly words: string }[] {
  const named = ({ id, label }: Agent) => agents.some((other) => other.id !== id && other.label === label) ? `${label} (${id})` : label;
  const first = agents.find((agent) => agent.default);
  return [{ id: "", words: first === undefined ? "The project's default agent" : `The default agent (${named(first)})` }, ...agents.map((agent) => ({ id: agent.id, words: named(agent) }))];
}

/** Beside a time, which is in the reader's own zone: the same moment in the schedule's zone, where the two differ. */
export function thereWords(at: string | null, timezone: string): string {
  if (at === null) return "";
  try {
    const clock = (timeZone?: string) => new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", ...(timeZone === undefined ? {} : { timeZone }) }).format(new Date(at));
    return clock() === clock(timezone) ? "" : ` your time, ${clock(timezone)} in ${timezone}`;
  } catch { return ""; }
}

/** A firing time in house style (When: the ISO value as dateTime, the full timestamp as title), or "Not reported". */
function Moment({ at }: { readonly at: string | null }): ReactElement {
  return at === null ? <>Not reported</> : <When at={at} />;
}

/**
 * A schedule's last run as a link named in words, its id as the title. A schedule that starts a new chat each time does not
 * name the run's chat, so its last run is said in words with no link (Recent runs links each run).
 */
function LastRun({ cron, runId, close }: { readonly cron: StudioCronView; readonly runId: string; readonly close: () => void }): ReactElement {
  const route = Object.hasOwn(cron, "newThread") && cron.newThread === true ? undefined : runOpenRoute({ id: runId, threadId: cron.threadId, entryId: cron.entry });
  return route === undefined ? <span title={runId}>A run of {cron.entry}</span> : <a href={routeHash(route)} title={runId} onClick={close}>Open last run</a>;
}

/** A schedule's newest runs: when each started (house style), how it went, and whether it was a Run now, each a link to the run. */
function RecentRunsList({ shown, close }: { readonly shown: RecentRuns; readonly close: () => void }): ReactElement {
  if (shown === "reading") return <p role="status">Reading recent runs…</p>;
  if (shown === "unavailable") return <p role="status">Recent runs could not be read. Press Recent runs to try again.</p>;
  if (shown.runs.length === 0) return <p role="status">This schedule has started no runs that this connection can see.</p>;
  return <ul className="schedule-runs">{shown.runs.map((run) => {
    const route = runOpenRoute(run);
    const runNow = Object.hasOwn(run, "startedBy") && run.startedBy?.schedule?.runNow === true;
    const when = <When at={run.createdAt} />;
    return <li key={run.id} data-testid="schedule-run">
      {route === undefined ? when : <a href={routeHash(route)} onClick={close}>{when}</a>}
      {` · ${runStatusLook(run.status).word}`}{runNow ? " · Run now" : ""}
    </li>;
  })}</ul>;
}
