import { useContext, useEffect, useRef, useState, type ReactElement } from "react";
import { stepLabel } from "../fork/step-label.js";
import { parseStudioThreadStateUpdate, StudioClientError, type StudioCheckpoint, type StudioEntryStateChannel, type StudioForkResult, type StudioInfo, type StudioRunView, type StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { DrawerFollow } from "../app/drawer-follow.js";
import { useLoad } from "../app/hooks.js";
import { useOptionalBreakpoints } from "../breakpoints/breakpoints-context.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useDevState } from "../drift/DevEvents.js";
import { entryLoadProblem } from "../failure/load-problem.js";
import { EditedFields } from "../fork/EditedFields.js";
import { JsonEditor } from "../fork/JsonEditor.js";
import { StateFormFields } from "../fork/StateFormFields.js";
import { formFor, formValue, fieldProblem, valuesProblem, type FormField, type StateForm } from "../fork/state-form.js";
import { rememberStateEdit } from "../fork/state-edit-record.js";
import { parseEdited, refusalWords } from "../fork/fork-words.js";
import type { Json } from "../state/json-patch.js";
import type { JsonValue } from "@omega/studio-protocol";
import { useRoute } from "../router/useRoute.js";
import { isGraphRoute } from "../router/routes.js";
import { EditStateFrame, EditStateLine } from "./edit-state-menu.js";
import { editStateMenuItem, stateWritable, threadIdle } from "./menu-items.js";
import { channelEffect, editableStateNodes, editedSides, nodeOutputEffect, refusedNodeWords, refusedStateNodes, type RefusedNode } from "./state-edit-words.js";
import { ReadableState } from "../fork/ReadableState.js";
import { ThreadBusyNote, threadBusyOf, type ThreadBusy } from "../fork/ThreadBusyNote.js";
import { refusedActionOnAttempt, refusedOnAttempt, refusedReason, roleCant } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { planHidden, splitHidden, type HiddenPlan, type HiddenValue } from "./hidden-values.js"; import { channelValue } from "./channel-value.js"; import { hiddenProblem, holdsHidden } from "./hidden-parts.js";
import { own } from "../util/shared-guards.js";
import "../fork/fork.css";
import "../fork/fork-result.css";
import "../receipts/receipts.css";

/**
 * Whether this page may write a thread's state now: wide, connected, its entry loads and runs, and the thread idle (no
 * run of it executing or waiting to start). Shared by this drawer and Thread state history's Edit state.
 */
/** One empty list, so a gate that declares no channels reports the same value every render. */
const NO_CHANNELS: readonly StudioEntryStateChannel[] = [];

export function useStateEditGate(entryId: string, threadId: string | undefined): {
  readonly writable: boolean; readonly loading: boolean; readonly lastRunId: string | null | undefined; readonly idle: boolean;
  /** A bridge entry: its state edits take only checkpoints mapped to the agent's own root checkpoint (stateWritable). */
  readonly bridge: boolean;
  /** The shared state channels the entry declares, each with its reducer's name (none for an entry that declares none). */
  readonly channels: readonly StudioEntryStateChannel[];
} {
  const { gate } = useConnection();
  const { project } = useProject();
  const thread = threadId === undefined ? undefined : project.threads[threadId];
  const lastRunId = thread?.lastRunId, idle = threadIdle(thread?.lastRunStatus);
  const { generation } = useDevState();
  const entry = useLoad(`edit-state-entry:${entryId}:${generation}`, (api) => api.entry(entryId));
  const writable = gate.kind === "ready" && entry.state === "ready" && entry.value.runnable && entryLoadProblem(entry.value) === undefined;
  const declared = entry.state === "ready" && Object.hasOwn(entry.value, "stateChannels") ? entry.value.stateChannels : undefined;
  return { writable, loading: gate.kind === "ready" && entry.state === "loading", lastRunId, idle, bridge: entry.state === "ready" && entry.value.kind === "bridge", channels: declared ?? NO_CHANNELS };
}

export { stateWritable, refusedStateNodes, refusedNodeWords };

/** The nodes that finished in the checkpoint's step and take an edit (not a decision): what its values can be written as. */
export function stateNodeChoices(steps: readonly StudioRunView["steps"][number][] | undefined, checkpoint: StudioCheckpoint | undefined): string[] {
  return editableStateNodes(steps, checkpoint);
}

/** Why each refused node at the checkpoint is not offered, one sentence each. */
export function RefusedNodes({ nodes }: { readonly nodes: readonly RefusedNode[] }): ReactElement | null {
  if (nodes.length === 0) return null;
  return <>{nodes.map((node) => <p key={node.nodeId} className="muted" data-testid="edit-state-refused" data-node-id={node.nodeId}>{refusedNodeWords(node)}</p>)}</>;
}

export function EditStateDrawer({ run: given, runId, entryId, close, graph }: DrawerProps): ReactElement {
  // The page's model can still be the previous turn's while the page moves to another: edit only the run the route names.
  const run = given !== undefined && given.runId === runId ? given : undefined;
  const { writable: pageWritable, loading, lastRunId, idle, bridge, channels } = useStateEditGate(entryId, run?.view?.threadId ?? undefined);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // update_state writes a node's output, not the workflow envelope. Match its newest-writable default.
  const checkpoint = run?.checkpoints.filter((item) => stateWritable(item, bridge ? run.view?.threadId ?? "" : undefined)).at(-1);
  const choices = stateNodeChoices(run?.view?.steps, checkpoint);
  const refused = refusedStateNodes(run?.view?.steps, checkpoint);
  const [chosen, choose] = useState<string>();
  const nodeId = chosen !== undefined && choices.includes(chosen) ? chosen : choices[0];
  const writable = pageWritable && editStateMenuItem.available(run, lastRunId, idle);
  const title = loading || nodeId === undefined ? "Edit state" : `Edit state: ${nodeId}`;
  // From the click on Fork from here the editor stays, whatever the page hears of the run: the fork is the conversation's newest
  // run at once, so this one could not be edited any more, and its page of what changed was gone before it was read. A fork
  // that the server refuses lets it go again.
  const [held, hold] = useState(false);
  const editor = useRef<ReactElement | undefined>(undefined);
  if (!held) editor.current = loading || !writable || checkpoint === undefined || nodeId === undefined ? undefined
    : <StateValues key={`${run!.runId}:${checkpoint.id}:${nodeId}`} checkpoint={checkpoint} nodeId={nodeId} choices={choices} choose={choose} channels={channels}
      threadId={run!.view!.threadId!} runId={run!.runId} close={close} drawerMounted={mounted} refused={refused} graph={graph} hold={hold} />;
  return <EditStateFrame title={title} close={close} busy={loading && !held}>
    {editor.current !== undefined ? editor.current : loading ? <EditStateLine /> : !writable ? <p className="muted">State can be edited when this run has stopped on a writable page.</p> :
      checkpoint === undefined ? <p className="muted">This run has no checkpoint after a step with a next step.</p> :
        refused.length > 0 ? <RefusedNodes nodes={refused} /> : <p className="muted">No step finished at this checkpoint, so it has no node output to edit.</p>}
  </EditStateFrame>;
}


/** A node's output without the keys of the declared channels: those are entered below, as what their reducer receives. */
function withoutChannels(original: unknown, channels: readonly StudioEntryStateChannel[]): unknown {
  if (original === null || typeof original !== "object" || Array.isArray(original)) return original;
  return Object.fromEntries(Object.entries(original).filter(([key]) => !channels.some((channel) => channel.name === key)));
}

/** The declared channels a JSON text names as keys: each goes through its reducer, so it says what its reducer does, not "replaces". */
function typedChannels(text: string, channels: readonly StudioEntryStateChannel[]): readonly { readonly channel: string; readonly words: string }[] {
  const typed = safeParse(text);
  if (typed === null || typeof typed !== "object" || Array.isArray(typed)) return [];
  return channels.filter((channel) => Object.hasOwn(typed, channel.name)).map((channel) => ({ channel: channel.name, words: channelEffect(channel.reducer).words }));
}

/** What Fork from here does, as a refusal says it: one line for the refusal up front and for a 403 at the attempt. */
const FORK_REFUSED_ACTION = "edit this run's state";
export const FORK_REFUSED_WORDS = roleCant(FORK_REFUSED_ACTION);

/** `null` when Fork from here is allowed (or undecided): it needs runs:create (the server's decision) and running this agent. */
export function forkRefusal(info: StudioInfo | undefined): string | null {
  return refusedReason(info, "runs:create") !== null || refusedReason(info, "run") !== null ? FORK_REFUSED_WORDS : null;
}

function safeParse(text: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

/**
 * A refused fork in words: an edit the server's fork planner refuses (a field the output lacks, a decision, a step that is
 * not finished) says what to enter or pick instead; anything else keeps the server's own sentence.
 */
function forkProblem(error: unknown): string {
  if (error instanceof StudioClientError && error.code.startsWith("patch_")) return `Could not fork from here: ${refusalWords(error.code, error.message, error.details).text}`;
  return `Could not fork from here: ${error instanceof Error ? error.message : String(error)}`;
}

/** Plain words for JSON that does not read, said as it is typed (never the parser's own message). */
export function jsonWords(what: string): string {
  return `${what} isn't valid JSON. Check for a missing quote, comma or bracket.`;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The editors (by their host's step setter) that have been brought into view and focused once already. */
const opened = new WeakSet<object>();

export function StateValues({ checkpoint, nodeId, choices, choose, threadId, runId, close, cancel = close, drawerMounted, channels = [], refused = [], graph, hold }: {
  readonly checkpoint: StudioCheckpoint; readonly nodeId: string; readonly threadId: string; readonly close: () => void;
  /** The run the checkpoint is of: a step output that is not an object (a plain-text input) is forked from it, replaced whole. */
  readonly runId?: string;
  /** Cancel: closes the drawer unless the editor sits inside a list it should return to. */
  readonly cancel?: () => void;
  readonly choices: readonly string[]; readonly choose: (nodeId: string) => void; readonly drawerMounted: { readonly current: boolean };
  /** The entry's declared shared state channels: each takes the value its reducer receives (a `last` channel's replaces it). */
  readonly channels?: readonly StudioEntryStateChannel[];
  /** Nodes that finished at this checkpoint and are not offered (decisions), each said with its reason. */
  readonly refused?: readonly RefusedNode[];
  /** The entry's graph as the page read it: each step to edit goes by its declared label, as the fork panel names it. */
  readonly graph?: DrawerProps["graph"];
  /** Asks the host to keep these values from the moment a fork is sent; false once the server refused it. */
  readonly hold?: (keep: boolean) => void;
}): ReactElement {
  const { connection } = useConnection();
  const [route, navigate] = useRoute();
  const follow = useContext(DrawerFollow);
  const breakpoints = useOptionalBreakpoints();
  // Fork from here posts the thread's state (POST /studio/v1/threads/{id}/state), which makes a run: the server decides it as
  // runs:create (actions.ts, updateThreadState). A caller whose list refuses runs:create, or running this agent at all, reads the
  // values but cannot change them, and Fork from here is off in the one refused look with FORK_REFUSED_WORDS on its own line under
  // it. A 403 that still comes back says the same line (refusedActionOnAttempt with FORK_REFUSED_ACTION), never a raw error.
  const runRefused = forkRefusal(connection.info);
  const nodes = Object.hasOwn(checkpoint.state, "nodes") ? checkpoint.state.nodes : undefined;
  const original = nodes !== null && typeof nodes === "object" && !Array.isArray(nodes) && Object.hasOwn(nodes, nodeId) ? nodes[nodeId] : {};
  // The step's own values: each edited value keeps the JSON type its key had here (a null or a new key takes anything).
  // A value the server hid ("[redacted]") is not a field: it is a locked row (HiddenValues), left out of the fork while its
  // key is as it was, so the server keeps it. Replace hidden value turns its row into a box (hidden-values.ts).
  const { editable: baseline, hidden } = splitHidden(withoutChannels(original, channels));
  const [replacements, setReplacements] = useState<Readonly<Record<string, string>>>({});
  const [text, setText] = useState(() => JSON.stringify(baseline, null, 2));
  // A step output that is not an object (a plain-text input, a number, a list) has no keys to set: what is entered replaces
  // it whole, as the fork's one operation (`replace` at its root). Plain text is typed as it reads, without JSON quotes.
  const whole = !isObject(baseline) && hidden.length === 0;
  const plain = whole && typeof baseline === "string";
  const [plainText, setPlainText] = useState(() => typeof baseline === "string" ? baseline : "");
  // The step's keys are a labelled form; the JSON editor is one toggle away and holds the same values.
  const [form, setForm] = useState<StateForm | undefined>(() => formFor(baseline));
  const [fields, setFields] = useState<readonly FormField[]>(() => form?.fields ?? []);
  const [asJson, setAsJson] = useState(form === undefined);
  const [continuing, setContinuing] = useState(false);
  const editField = (key: string, value: string) => { setProblem(undefined); setFields((current) => current.map((field) => field.key === key ? { ...field, text: value } : field)); };
  const toJson = () => {
    const stuck = form === undefined ? undefined : fields.map(fieldProblem).find((found) => found !== undefined);
    if (stuck !== undefined) { setProblem(`${stuck} Fix it first, so nothing you typed is lost.`); return; }
    setProblem(undefined);
    if (form !== undefined) setText(JSON.stringify(formValue(form, fields), null, 2));
    setAsJson(true);
  };
  const ids = `edit-state-${`${checkpoint.id}-${nodeId}`.replace(/[^\w-]/g, "_")}`;
  // As JSON, a value of another type than its key had is said under the editor while it is typed.
  const jsonWrong = !asJson || plain ? undefined : safeParse(text) === undefined ? jsonWords("This") : valuesProblem(baseline, safeParse(text));
  const toForm = () => {
    if (jsonWrong !== undefined) return;
    const edited = parseEdited(text);
    if ("problem" in edited) { setProblem(edited.problem); return; }
    const next = formFor(edited.value, baseline);
    if (next === undefined) { setProblem("Only an object of values can be edited as a form. Keep editing as JSON."); return; }
    setProblem(undefined); setForm(next); setFields(next.fields); setAsJson(false);
  };
  const [adds, setAdds] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string>();
  // Another run on the conversation holds it (409 thread_busy): said with Open run and Stop it, its ids behind Copy reference.
  const [heldBy, setHeldBy] = useState<ThreadBusy>();
  const [saved, setSaved] = useState<{ readonly answer: StudioThreadStateUpdateResult; readonly before: unknown; readonly after: unknown }>();
  // A whole-value fork: the new run, which runs on from the edit at once, and what changed.
  const [ran, setRan] = useState<{ readonly answer: StudioForkResult; readonly before: unknown; readonly after: unknown }>();
  const locked = busy || runRefused !== null;
  const pending = useRef(false), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  // On open the editor comes into view and its first value takes the focus (as JSON, the code editor focuses itself
  // once loaded). With no values of its own, the step picker takes it.
  const stage = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = stage.current;
    if (element === null) return;
    // Only as the editor first opens. Choosing another step remounts these values: the focus the old picker had goes to
    // the new one, so the keyboard can go on through the steps.
    if (opened.has(choose)) {
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost) element.querySelector("select")?.focus({ preventScroll: true });
      return;
    }
    opened.add(choose);
    // In History's full-screen Edit state sheet on a phone, the sheet's own Back holds the focus as it opens (a modal dialog).
    if (element.closest('[data-testid="history-edit-sheet"][role="dialog"]') !== null) return;
    element.scrollIntoView?.({ block: "start" });
    const first = element.querySelector<HTMLElement>("[data-testid='edit-state-text']") ?? element.querySelector<HTMLElement>(".state-form [data-testid^='state-field-']")
      ?? (element.querySelector(".state-form") === null && !asJson ? element.querySelector<HTMLElement>("select") : null);
    first?.focus({ preventScroll: true });
    // Once, as the editor opens (it is keyed by run, saved point and step; `choose` is its host's, kept across steps).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The page moves to the fork only after the drawer holds its own run: moved in the same update, the page's next run
  // replaced the drawer (and its result) with an empty one for that run.
  const forked = saved?.answer.run ?? ran?.answer.run;
  // The result takes the form's place, which was scrolled down to its Fork bar: its first line comes into view below the
  // sticky header (scroll-margin-top, fork.css) and takes the focus the gone button had.
  const forkedLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const line = forkedLine.current;
    if ((saved === undefined && ran === undefined) || line === null) return;
    line.scrollIntoView?.({ block: "start" });
    line.focus({ preventScroll: true });
  }, [saved, ran]);
  useEffect(() => {
    // Only the run changes: the page keeps its view, the subgraph it shows and its detail level (as EntryView's showRun).
    const at = isGraphRoute(route) ? route : undefined;
    if (forked !== undefined && follow !== undefined) navigate({ kind: "thread", threadId: forked.threadId ?? threadId, runId: forked.id, xray: at?.xray ?? 0,
      ...(at?.view === undefined ? {} : { view: at.view }), ...(at?.focusId === undefined ? {} : { focusId: at.focusId }) });
    // Once per fork made here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forked]);
  const shared = own(checkpoint.state, "state");
  const channelWrong = channels.some((channel) => "problem" in channelValue(channel, own(shared, channel.name), Object.hasOwn(adds, channel.name) ? adds[channel.name]! : ""));
  const open = (answer: Pick<StudioThreadStateUpdateResult, "run">) => {
    navigate({ kind: "thread", threadId: answer.run.threadId ?? threadId, runId: answer.run.id, xray: 0 });
    close();
  };
  const save = async () => {
    if (pending.current || runRefused !== null) return;
    setProblem(undefined); setHeldBy(undefined);
    try {
      const formProblem = asJson || form === undefined ? undefined : fields.map(fieldProblem).find((found) => found !== undefined);
      if (formProblem !== undefined) { setProblem(formProblem); return; }
      if (whole) { await forkWhole(); return; }
      const edited = asJson || form === undefined ? parseEdited(text) : { value: formValue(form, fields) as Json };
      if ("problem" in edited) { setProblem(jsonWords("This")); return; }
      // A value of another type is already said at its field; nothing is sent.
      if (asJson && valuesProblem(baseline, edited.value) !== undefined) return;
      if (channelWrong) return;
      // Hidden values: left out while their key is as it was, or sent with what was typed for them (said at their rows).
      const plan = isObject(edited.value) ? planHidden(edited.value, baseline, hidden, replacements) : undefined;
      if (plan?.problem !== undefined) return;
      const values: Record<string, unknown> = plan?.values ?? { ...(edited.value as object) };
      for (const channel of channels) {
        const read = channelValue(channel, own(shared, channel.name), Object.hasOwn(adds, channel.name) ? adds[channel.name]! : "");
        if ("value" in read) Object.defineProperty(values, channel.name, { value: read.value, enumerable: true, writable: true, configurable: true });
      }
      // With only hidden values left, the server writes the step's own output back (asNode alone): nothing is lost.
      const request = parseStudioThreadStateUpdate({ checkpointId: checkpoint.id, asNode: nodeId, ...(plan !== undefined && hidden.length > 0 && Object.keys(values).length === 0 ? {} : { values }) });
      pending.current = true; setBusy(true); hold?.(true);
      // This base client exposes the endpoint through send; keep its authentication and error handling.
      const answer = await connection.call((api) => api.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request));
      const sides = editedSides(checkpoint.state, answer.state.values, nodeId);
      rememberStateEdit(answer.run.id, sides);
      // Our write's stream update can unmount these values before its response; closing the drawer cancels navigation.
      if (!drawerMounted.current) return;
      // Every save shows what changed and the state the server holds after the reducers ran; Open run follows.
      if (active.current) setSaved({ answer, ...sides }); else open(answer);
      // In a run's drawer the page selects the new fork at once (header, map) while the drawer stays on this result: the
      // drawer is told to stay here in the same update as the result, and the page moves once that is shown (below).
      if (active.current && follow !== undefined) follow(answer.run.id);
    } catch (error) {
      hold?.(false);
      const held = threadBusyOf(error);
      if (held !== undefined) { if (active.current) setHeldBy(held); return; }
      if (active.current) setProblem(refusedActionOnAttempt(error, FORK_REFUSED_ACTION, connection.info, "runs:create") ?? forkProblem(error));
    } finally { pending.current = false; if (active.current) setBusy(false); }
  };
  // The whole value as typed: plain text as it reads, anything else as JSON. Sent as the fork's one operation, which replaces
  // the step's output at its root; the new run runs on from there (an edited input step is the new run's input).
  const forkWhole = async () => {
    const edited = plain ? { value: plainText as Json } : parseEdited(text);
    if ("problem" in edited) { setProblem(`${jsonWords("This")} Text goes in double quotes, such as "Where is order 43?".`); return; }
    if (runId === undefined) { setProblem("Open this checkpoint from its run to edit this step's output."); return; }
    if (holdsHidden(edited.value)) { setProblem(hiddenProblem(nodeId, { at: [], why: "typed" })); return; }
    pending.current = true; setBusy(true); hold?.(true);
    const savedBreakpoints = breakpoints?.sendable();
    const answer = await connection.call((api) => api.fork(runId, {
      checkpointId: checkpoint.id, patch: [{ nodeId, op: "replace", path: "", value: edited.value as JsonValue }],
      ...(savedBreakpoints === undefined ? {} : { breakpoints: savedBreakpoints })
    }, { background: true }));
    const after = { ...checkpoint.state, nodes: { ...(isObject(nodes) ? nodes : {}), [nodeId]: edited.value } };
    const sides = editedSides(checkpoint.state, after, nodeId);
    rememberStateEdit(answer.run.id, sides);
    if (!drawerMounted.current) return;
    if (active.current) setRan({ answer, ...sides }); else open(answer);
    if (active.current && follow !== undefined) follow(answer.run.id);
  };
  // Continue runs the steps after the edit and opens the run; if it cannot start, the run stays open to read and the page says why.
  const carryOn = async (answer: StudioThreadStateUpdateResult) => {
    setProblem(undefined); setContinuing(true);
    const savedBreakpoints = breakpoints?.sendable();
    try {
      await connection.call((api) => api.continueRun(answer.run.id, savedBreakpoints === undefined ? {} : { breakpoints: savedBreakpoints }, { background: true }));
      // The run's own updates can take these values away before the answer, as on save: the drawer is still open then.
      if (active.current || drawerMounted.current) open(answer); else navigate({ kind: "thread", threadId: answer.run.threadId ?? threadId, runId: answer.run.id, xray: 0 });
    } catch (error) {
      if (active.current) setProblem(refusedOnAttempt(error, "run", connection.info) ?? `Could not continue: ${error instanceof Error ? error.message : String(error)}`);
    } finally { if (active.current) setContinuing(false); }
  };
  // What a fork does with the hidden values for the values as typed: a change that would lose one waits for its replacement.
  const typedNow = asJson ? safeParse(text) : form === undefined ? undefined : formValue(form, fields);
  const hiddenPlan = isObject(typedNow) && (hidden.length > 0 || holdsHidden(typedNow)) ? planHidden(typedNow, baseline, hidden, replacements) : undefined;
  const hiddenProblemId = `${ids}-hidden-problem`;
  // Fork from here is off while a value said wrong at its field (JSON that does not read, another type) is there.
  const refusedValue = (asJson ? jsonWrong !== undefined : fields.some(fieldProblem)) || channelWrong || hiddenPlan?.problem !== undefined;
  if (ran !== undefined) {
    return <section className="fork-stage" aria-label="Forked state" data-testid="edit-state-result">
      <p role="status" tabIndex={-1} ref={forkedLine} className="edit-state-forked" data-testid="edit-state-forked">Forked from here with the new value. The new branch runs the next steps from it; Open run shows it.</p>
      <EditedFields before={ran.before} after={ran.after} testId="edit-state-edited" />
      <div className="fork-actions fork-actions-bar" data-testid="edit-state-actions">
        <button type="button" className="button" data-variant="primary" data-testid="edit-state-open-run" onClick={() => open(ran.answer)}>Open run</button>
      </div>
    </section>;
  }
  if (saved !== undefined) {
    return <section className="fork-stage" aria-label="Forked state" data-testid="edit-state-result">
      <p role="status" tabIndex={-1} ref={forkedLine} className="edit-state-forked" data-testid="edit-state-forked">Forked from here. The new branch is stopped before the next step. Continue runs the next steps; Open run shows it as it is.</p>
      <EditedFields before={saved.before} after={saved.after} testId="edit-state-edited" />
      <p className="diff-value-label">The server's state after the reducers ran</p>
      <ReadableState value={saved.answer.state.values} label="State after the fork" testId="edit-state-after" />
      {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
      <div className="fork-actions fork-actions-bar" data-testid="edit-state-actions">
        <button type="button" className="button" data-variant="primary" aria-busy={continuing} disabled={continuing} data-testid="edit-state-continue" onClick={() => { void carryOn(saved.answer); }}>
          {continuing ? "Continuing…" : "Continue"}</button>
        <button type="button" className="button" data-variant="secondary" disabled={continuing} data-testid="edit-state-open-run" onClick={() => open(saved.answer)}>Open run</button>
      </div>
    </section>;
  }
  return <section ref={stage} className="fork-stage" aria-label="State values">
    <div className="state-form-step">
      <label className="state-form-step">Step to edit<select className="select" value={nodeId} disabled={busy} data-testid="edit-state-node" onChange={(event) => { if (!pending.current) choose(event.target.value); }}>
        {choices.map((id) => <option key={id} value={id}>{stepLabel(graph, id)}</option>)}
      </select></label>
      {(asJson ? form !== undefined || formFor(safeParse(text)) !== undefined : true) &&
        <button type="button" className="text-button state-form-mode" data-testid={asJson ? "edit-state-as-form" : "edit-state-as-json"} disabled={busy}
          onClick={asJson ? toForm : toJson}>{asJson ? "Edit as a form" : "Edit as JSON"}</button>}
    </div>
    <p className="muted" data-testid="edit-state-nested-note">Step to edit lists top-level steps. A nested step's state can't be edited here.</p>
    <RefusedNodes nodes={refused} />
    <p className="muted" data-testid="edit-state-node-effect" data-effect="replaces">{whole
      ? `What you enter replaces this step's whole output at step ${checkpoint.superstep + 1}.${plain ? " Type the text as it reads, without quotes." : ""}`
      : nodeOutputEffect(checkpoint.superstep + 1, asJson).words}</p>
    <p className="muted">{whole ? "Fork from here makes a new branch from this checkpoint and runs the next steps with what you enter. Open run shows it."
      : "Fork from here makes a new branch that stops before the next step. Once it is made, Continue runs the next steps and Open run shows the branch as it is."}</p>
    {plain
      ? <label className="state-form-label">{stepLabel(graph, nodeId)} text
        <textarea className="json-field" rows={3} value={plainText} spellCheck={false} disabled={locked} data-testid="edit-state-text"
          onChange={(event) => { setProblem(undefined); setPlainText(event.target.value); }} /></label>
      : asJson
      // The JSON editor always takes typing: a caller who may not fork reads the values instead.
      ? runRefused !== null ? <ReadableState value={safeParse(text)} label={`${nodeId} state values`} testId="edit-state-read-only" />
        : <JsonEditor initial={text} label={`${nodeId} state values`} onChange={setText} invalid={jsonWrong !== undefined} describedBy={jsonWrong === undefined ? undefined : `${ids}-json-problem`} />
      : <StateFormFields fields={fields} disabled={locked} onField={editField} idPrefix={`${ids}-field`} />}
    {jsonWrong !== undefined && <p className="form-problem" role="alert" id={`${ids}-json-problem`}>{jsonWrong}</p>}
    <HiddenValues hidden={hidden} plan={hiddenPlan} replacements={replacements} disabled={locked} ids={ids}
      onReplace={(path, value) => { setProblem(undefined); setReplacements((current) => ({ ...current, [path]: value })); }}
      onKeep={(path) => { setProblem(undefined); setReplacements((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== path))); }} />
    {hiddenPlan?.problem !== undefined && <p className="form-problem" id={hiddenProblemId} data-testid="edit-state-hidden-problem">{hiddenPlan.problem}</p>}
    {asJson && typedChannels(text, channels).map(({ channel, words }) => <p key={channel} className="muted" data-testid={`edit-state-json-effect-${channel}`}>{channel}: {words}</p>)}
    {channels.length > 0 && <fieldset className="fork-stage" disabled={locked}>
      <legend>Shared state channels</legend>
      <p className="muted">Each channel says whether what you enter adds to its value or replaces it. Leave a channel empty to leave it alone.</p>
      {channels.map((channel) => {
        const current = own(shared, channel.name), entered = Object.hasOwn(adds, channel.name) ? adds[channel.name]! : "";
        const { effect, words } = channelEffect(channel.reducer);
        const read = channelValue(channel, current, entered), wrong = "problem" in read ? read.problem : undefined, wrongId = `${ids}-channel-${channel.name.replace(/[^\w-]/g, "_")}-problem`;
        return <div key={channel.name} data-testid={`edit-state-channel-${channel.name}`} data-effect={effect}>
          <p><strong>{channel.description ?? channel.name}</strong>{" "}
            <span className="muted">{channel.description === undefined ? "" : <><span className="muted">{channel.name}</span> · </>}Reducer: {channel.reducer}</span></p>
          <p data-testid={`edit-state-channel-effect-${channel.name}`}>{words}{effect === "replaces" && typeof current === "string" ? " Type the text as it reads, without quotes." : ""}</p>
          {current !== undefined && <p className="muted">Current: <code>{JSON.stringify(current)}</code></p>}
          <textarea className="json-field" rows={2} value={entered} spellCheck={false} data-testid={`edit-state-channel-add-${channel.name}`}
            aria-invalid={wrong !== undefined} {...(wrong === undefined ? {} : { "aria-describedby": wrongId })}
            aria-label={effect === "replaces" ? `${channel.name}: ${typeof current === "string" ? "text" : "JSON value"} that replaces the current value` : `${channel.name}: JSON value to ${effect === "adds" ? "add" : "send"} through the ${channel.reducer} reducer`}
            onChange={(event) => { setAdds({ ...adds, [channel.name]: event.target.value }); setProblem(undefined); }} />
          {wrong !== undefined && <p className="form-problem" role="alert" id={wrongId}>{wrong}</p>}
          {"value" in read && <p className="muted" data-testid={`edit-state-channel-preview-${channel.name}`}>
            {effect === "replaces" ? <>Replaces the current value with <code>{typeof read.value === "string" ? JSON.stringify(read.value) : entered.trim()}</code> when you fork.</>
              : <>{effect === "adds" ? "Adds" : "Sends"} <code>{entered.trim()}</code>, applied by {channel.reducer} when you fork.</>}
            {read.kept.length > 0 && <> Kept as {read.kept.length === 1 ? "it is" : "they are"} (hidden): {read.kept.join(", ")}.</>}</p>}
        </div>;
      })}
    </fieldset>}
    {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
    {heldBy !== undefined && <ThreadBusyNote busy={heldBy} stopped={() => setHeldBy(undefined)}
      open={(runId, held) => { navigate({ kind: "thread", threadId: held, runId, xray: 0 }); close(); }} />}
    <div className="fork-actions fork-actions-bar" data-testid="edit-state-actions">
      <span className="refused-control">
        <button type="button" className="button" data-variant="primary" aria-busy={busy} disabled={locked || refusedValue} data-testid="edit-state-save" onClick={() => { void save(); }}
          {...(runRefused === null ? hiddenPlan?.problem === undefined ? {} : { "aria-describedby": hiddenProblemId } : { "data-refused": "true", title: runRefused, "aria-describedby": "edit-state-refused" })}>
          {busy ? "Forking…" : "Fork from here"}</button>
        <RefusedNote reason={runRefused} id="edit-state-refused" className="refused-line" />
      </span>
      <button type="button" className="button" data-variant="secondary" onClick={cancel}>Cancel</button>
    </div>
  </section>;
}


/**
 * Each value the server hid, as a locked row: "kept as is (hidden)", no box. Replace hidden value turns the row into a
 * box whose text takes the hidden value's place when you fork; Keep hidden value turns it back.
 */
function HiddenValues({ hidden, plan, replacements, disabled, ids, onReplace, onKeep }: {
  readonly hidden: readonly HiddenValue[]; readonly plan: HiddenPlan | undefined; readonly replacements: Readonly<Record<string, string>>;
  readonly disabled: boolean; readonly ids: string; readonly onReplace: (path: string, text: string) => void; readonly onKeep: (path: string) => void;
}): ReactElement | null {
  if (hidden.length === 0) return null;
  return <div className="state-form-hidden" data-testid="edit-state-hidden">
    {hidden.map((item, index) => {
      const id = `${ids}-hidden-${index}`;
      const replacing = Object.hasOwn(replacements, item.path);
      const needed = plan?.needed.includes(item) === true;
      return <div className="state-form-field" key={item.path} data-testid="edit-state-hidden-value" data-path={item.path} data-replacing={replacing}>
        {replacing ? <>
          <label className="state-form-label"><span id={`${id}-label`}>{item.path}{item.kind === "json" && <span className="muted"> (JSON)</span>}</span>
            <input className="input text-field" id={`${id}-box`} aria-labelledby={`${id}-label`} aria-describedby={`${id}-words`} spellCheck={false} disabled={disabled}
              value={replacements[item.path]} onChange={(event) => onReplace(item.path, event.target.value)} /></label>
          <p className="muted" id={`${id}-words`}>Takes the hidden value's place when you fork.</p>
          <button type="button" className="text-button state-form-mode" disabled={disabled} onClick={() => onKeep(item.path)}>Keep hidden value</button>
        </> : <>
          <p className="state-form-label"><span id={`${id}-label`}>{item.path}</span>{" "}
            <span className="muted" id={`${id}-words`}>{needed ? `hidden: a fork writes ${item.key} whole, so this value needs a new one. Choose Replace hidden value to type it.` : "kept as is (hidden)"}</span></p>
          <button type="button" className="text-button state-form-mode" disabled={disabled} aria-describedby={`${id}-label`}
            onClick={() => onReplace(item.path, "")}>Replace hidden value</button>
        </>}
      </div>;
    })}
  </div>;
}
