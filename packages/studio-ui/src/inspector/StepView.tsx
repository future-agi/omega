// The step view (STUDIO-10X §6.3 placement rule and §6.6; ruling 2026-10-21): a step row, a node on the map, or Why?
// opens it in the left column, in the turns' place, with the composer under it and the full map on the right. It says in
// plain words what the step did (its output by the answer rules), why (what it was told and given) and what it used
// (the model, its calls and tokens, the tools it called). Never the runtime record: ids and raw fields are behind Show
// raw events. "← Conversation" or Esc goes back to the story where the reader was.
//
// Calm rule 14 in every state (verdict S1-r9 #1): its controls are ← Conversation, the verbs under what it did
// (Replay from here among them, the ⋯ keeps it as a menu item too, and while the ⋯ is open its item is the one
// Replay from here in view), Try this call (an agent step that
// made a model call, when the server tries calls) and its ⋯ (StepMenu: Show raw events; Settings for this step when the
// agent declares any). What it was told and what it did show whole (rule 15:
// nothing a reader must judge is cut), and so does every call it made: "LLM calls (N)" lists them as a page, each open,
// with no toggle of its own (lane S2-TRACE: the owner's "I can't see traces"; it took the place of Show every call, so
// the step view has the same count). The raw record is laid out in full, not in a box that scrolls. Try this call takes
// the step view's place (try-call/TryCallView.tsx); Esc or "← <step>" comes back here. While the agent's code does not
// load (`canTry` false), a past step keeps its name and its calls and offers no Try this call.

import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { keysReach } from "../app/modal-stack.js";
import type { StudioGraphDocument, StudioNodeCall, StudioRunStarter, StudioTraceModelCall } from "@omega/studio-protocol/client";
import { StartedByLine } from "../run/StartedBy.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { NodeCalls } from "../calls/NodeCalls.js";
import { callsInside } from "../calls/calls-inside.js";
import { useNodeCalls } from "../calls/useNodeCalls.js";
import { AddToDataset } from "../datasets/AddToDataset.js";
import { NodeForkActions, nodeForkPoints } from "../fork/ForkActions.js";
import { footOrigin, recordOrigin } from "../fork/lineage.js";
import { useParentRun } from "../fork/useParentRun.js";
import { useForkChanges } from "../fork/StateChanged.js";
import { aboutLine, kindWord, nodeName } from "../graph/node-words.js";
import { changedFields, editedValue, shownEdit } from "../graph/node-preview.js";
import type { ChildStep } from "../graph/subgraph-status.js";
import { attemptLine, failureState, nodeRecord, shownStatus, stepDuration, type NodeStepRecord } from "../node-panel/node-record.js";
import { NodeAbout } from "../node-panel/NodeAbout.js";
import { TeamAgentMay } from "../team/TeamAgentAbout.js";
import { NodeGear, useHasNodeGear } from "../presets/NodeGear.js";
import type { RunModel } from "../run/run-model.js";
import { stepCheckpoints } from "../run/run-model.js";
import { graphStepValues, type KeptValue } from "../run/graph-steps.js";
import { isRunExecuting, NODE_STATUS_LOOK } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { answerShape } from "../render/answer-shape.js";
import { AnswerBody } from "../story/AnswerView.js";
import { withStepLabel } from "../render/decided-sentence.js";
import { DECISION_KINDS } from "../fork/fork-words.js";
import { usePresets } from "../presets/usePresets.js";
import { useRunTrace } from "../calls/useRunTrace.js";
import { LazyTryCallView as TryCallView } from "../try-call/LazyTryCallView.js";
import { useTryStart } from "../try-call/useTryStart.js";
import { TryCallButton } from "../try-call/TryCallButton.js";
import { refusedReason } from "../connection/caller-may.js";
import { takeOpenCall, usePendingCall } from "./open-call.js";
import { callsHeading, outputCall, recordCalls, tryableCalls } from "./step-calls.js";
import { calledWith, givenByCall, inputWords, toldText, usedWords } from "./step-words.js";
import { StepMenu, type StepMenuItem } from "./StepMenu.js";
import { StepLink } from "./StepLink.js";
import type { GraphRoute } from "../router/routes.js";
import { openCompare } from "../compare/open-compare.js";
import { clampText } from "../threads/history-value.js";
import "../compare/compare.css";
import { StateDiff } from "./StateDiff.js";
import { diffState } from "./state-diff.js";
import { edgeText } from "../graph/model.js";
import "./inspector.css";
import "./edit-mark.css";

const LIVE: ReadonlySet<string> = new Set(["starting", "running", "waiting"]);

/** After inspection closes and the story is visible, return focus without stealing it from another control. */
export function restoreStepFocus(opener: HTMLElement | null, heading: HTMLElement | null, mapButton: HTMLElement | null): void {
  const doc = heading?.ownerDocument ?? opener?.ownerDocument;
  if (doc === undefined || doc.activeElement !== doc.body) return;
  const hiddenMap = opener?.isConnected && opener.closest('[data-testid="map-pane"][hidden]');
  for (const target of [opener, hiddenMap ? mapButton : null, heading]) {
    if (target?.isConnected && target !== doc.body) {
      target.focus({ preventScroll: true });
      if (doc.activeElement === target) return;
    }
  }
}

export interface StepViewProps {
  readonly run: RunModel | undefined;
  readonly graph: StudioGraphDocument | undefined;
  readonly nodeId: string;
  /** The selected checkpoint (an earlier step), else the newest. */
  readonly stepIndex: number | undefined;
  readonly entryId: string;
  /** Keep the entry/thread and graph context when sharing the displayed step. */
  readonly route?: GraphRoute;
  /** No changes from here (an agent that cannot run). */
  readonly readOnly: boolean;
  /** The story column is visible; a narrow map keeps it mounted while hidden. Defaults to true. */
  readonly visible?: boolean;
  /** "Turn 1 · v1 · step 3 of 5". */
  readonly where: string | undefined;
  readonly close: () => void;
  /**
   * Opens the fork editor at a step (Edit output and fork, Replay from here). Undefined where nothing can be forked
   * now (the agent's file does not load: omega dev refuses a fork), so neither is offered, while the rest of the step
   * view stays as it is (Keep as a test reads only the stored run).
   */
  readonly openFork: ((index: number, nodeId: string | undefined) => void) | undefined;
  /** Reruns the selected whole turn from its stored input; absent when the page cannot start a run. */
  readonly runAgain?: ((runId: string) => void) | undefined;
  /** Opens the whole state after a step (its index), with what changed in it: State and Diff, beside the map. */
  readonly openState?: ((index: number) => void) | undefined;
  /** Opens every call at once (a link that asked for the step's calls, `tab=calls`). */
  readonly callsOpen?: boolean;
  /** Opens another run at this step's calls (the run a version took this step from). */
  readonly openRunCalls?: (runId: string) => void;
  /** The agent's name ("Support"), for Try this call's words. */
  readonly agent?: string;
  /** Opens a run (a rerun from this step that Try this call started). */
  readonly openRun?: (runId: string, threadId: string | null) => void;
  /** Timing is in the right column: its model-call rows offer Try this call, so the list here does not (calm rule 14). */
  readonly timingShown?: boolean;
  /** More for the ⋯ (the page's: Settings for the node's agent, Edit code). */
  readonly moreMenu?: readonly StepMenuItem[];
  /**
   * Whether a call of this step can be tried now (default true). False while the agent's file does not load: omega dev
   * refuses every try then, so Try this call is not offered, nor opened from elsewhere (Timing, a link).
   */
  readonly canTry?: boolean;
  /**
   * A node of the child graph the map has open: its status and step record as the map's card reads them (the child run
   * the parent's step recorded), so the step view and the card say the same.
   */
  readonly child?: ChildStep | undefined;
  /** The map card's own time for this run of the step (graph/map-overlay.ts, from the server's totals), so the step view and the card say one figure; else its record's timestamps. */
  readonly time?: string | undefined;
  /** Which run of the node is shown (1 for its first), where no saved point tells them apart (routes.ts `pass`). */
  readonly pass?: number | undefined;
}

/** A call asked for elsewhere. The page goes to it once: from then on the person decides what the page shows. */
interface AskedCall {
  readonly runId: string;
  readonly nodeId: string;
  readonly callId: string;
  reached: boolean;
}

export function StepView(props: StepViewProps): ReactElement {
  const { run, graph, nodeId, entryId, readOnly } = props;
  const node = graph?.nodes.find((item) => item.id === nodeId);
  const name = node === undefined ? nodeId : nodeName(node);
  const { connection } = useConnection();
  // Try this call, on one model call of this step (its id), in the step view's place.
  const [trying, setTrying] = useState<string | undefined>();
  // Trying a call is the operator's ("calls:try"): a caller whose list leaves it out finds Try this call off, with the reason,
  // and a refusal still met reading the call's starting point is said beside it, the step view kept.
  const tryRefused = refusedReason(connection.info, "calls:try");
  const [tryRefusal, setTryRefusal] = useState<string | undefined>();
  useEffect(() => { setTrying(undefined); setTryRefusal(undefined); }, [nodeId, run?.runId]);
  // A call asked for elsewhere (Timing's Try this call, a story row's model call): taken once this step view shows it.
  const pending = usePendingCall();
  const [asked, setAsked] = useState<AskedCall | undefined>();
  // Another step forgets it, so that coming back shows this step like any other.
  useEffect(() => { setAsked((call) => call?.runId === run?.runId && call?.nodeId === nodeId ? call : undefined); }, [nodeId, run?.runId]);
  useEffect(() => {
    if (run === undefined) return;
    const request = takeOpenCall(run.runId, nodeId);
    if (request === undefined) return;
    if (request.tryIt && tryRefused === null) setTrying(request.callId); else setAsked({ runId: request.runId, nodeId, callId: request.callId, reached: false });
  }, [pending, run, nodeId]);
  // Opening a try is a change (it costs a model call), so a page that cannot run offers none (readOnly); one already open
  // stays open, with its answers, when the page becomes read-only: the person's work is never dropped.
  const canTry = props.canTry !== false && node?.kind === "agent" && (connection.info?.capabilities ?? []).includes("call-try");
  if (trying !== undefined && run !== undefined && canTry && tryRefused === null) {
    return <TryHost run={run} graph={graph} nodeId={nodeId} name={name} entryId={entryId} agent={props.agent ?? "the agent"} callId={trying}
      pick={setTrying} close={() => setTrying(undefined)} openRun={props.openRun}
      refuse={(words) => { setTrying(undefined); setTryRefusal(words); }} />;
  }
  const tryable = canTry && !readOnly;
  return <StepPage {...props} onTry={tryable && tryRefused === null ? (callId) => { setTryRefusal(undefined); setTrying(callId); } : undefined}
    tryOff={tryable ? tryRefused : null} tryRefusal={tryRefusal} tryShown={props.timingShown !== true} asked={asked} />;
}

/**
 * Try this call on the step's model calls, read from the turn's trace tree (each with what it was sent and its cost), and
 * the call's starting point from the server (what the turn ran it with, and the setting it ran with).
 */
function TryHost({ run, graph, nodeId, name, entryId, agent, callId, pick, close, openRun, refuse }: {
  readonly run: RunModel; readonly graph: StudioGraphDocument | undefined; readonly nodeId: string; readonly name: string; readonly entryId: string;
  readonly agent: string; readonly callId: string; readonly pick: (callId: string) => void; readonly close: () => void;
  readonly openRun: StepViewProps["openRun"];
  /** A refusal (403) met reading the call's starting point: back to the step view, which says it beside Try this call. */
  readonly refuse: (words: string) => void;
}): ReactElement {
  const loaded = useRunTrace(run.runId, run);
  const presets = usePresets(entryId);
  const start = useTryStart(run.runId, callId);
  const refusal = start.state === "failed" ? start.refusal : undefined;
  useEffect(() => { if (refusal !== undefined) refuse(refusal); }, [refusal]);
  if (loaded.state !== "ready" || start.state === "loading") {
    return (
      <section className="try-call" data-testid="try-call-loading">
        <button type="button" className="text-button" onClick={close}>← {name}</button>
        <p className="muted">{loaded.state === "failed" ? loaded.message : "Reading the call…"}</p>
      </section>
    );
  }
  const calls: readonly StudioTraceModelCall[] = tryableCalls(loaded.tree, nodeId);
  const index = calls.findIndex((item) => item.call.callId === callId);
  if (index < 0) {
    return (
      <section className="try-call" data-testid="try-call-missing">
        <button type="button" className="text-button" onClick={close}>← {name}</button>
        <p className="muted">This call's prompt was not kept, so it cannot be tried.</p>
      </section>
    );
  }
  if (start.state === "failed" && start.refusal !== undefined) {
    // Said beside Try this call on the step view, which this gives way back to at once (refuse, above).
    return <section className="try-call" data-testid="try-call-loading"><p className="muted">Reading the call…</p></section>;
  }
  if (start.state === "failed") {
    return (
      <section className="try-call" data-testid="try-call-missing">
        <button type="button" className="text-button" onClick={close}>← {name}</button>
        <p className="problem" role="alert">{start.message}</p>
      </section>
    );
  }
  const option = presets.catalog?.options.agents.find((item) => item.nodeId === nodeId);
  return (
    <TryCallView run={run} entryId={entryId} agent={agent} nodeId={nodeId} stepName={name} calls={calls} index={index}
      pick={(at) => pick(calls[at]!.call.callId)} start={start.start} settable={option !== undefined && !option.inline}
      close={close} openRun={openRun} graph={graph} />
  );
}

function StepPage({ run, graph, nodeId, stepIndex, entryId, route, readOnly, visible = true, where, close, openFork, openState, runAgain, callsOpen = false, openRunCalls, moreMenu = [], onTry, tryOff, tryRefusal, tryShown, asked, child, time, pass }: StepViewProps & {
  readonly onTry: ((callId: string) => void) | undefined; readonly tryShown: boolean; readonly asked: AskedCall | undefined;
  /** Why this caller may not try a call (null: it may, or the page offers no try). */
  readonly tryOff: string | null; readonly tryRefusal: string | undefined;
}): ReactElement {
  const node = graph?.nodes.find((item) => item.id === nodeId);
  const name = node === undefined ? nodeId : nodeName(node);
  const title = useRef<HTMLHeadingElement>(null);
  // Focus only once the story is visible, including when a retained step comes back from the narrow map.
  // Keep this passive: EntryView captures the opener in its layout effect before the title takes focus.
  useEffect(() => { if (visible) title.current?.focus({ preventScroll: true }); }, [nodeId, visible]);
  const checkpoint = run === undefined || stepIndex === undefined ? undefined : stepCheckpoints(run)[stepIndex];
  // A child step's record is its child run's (the parent run's checkpoints and lineage do not hold it); a grandchild's,
  // which its parent keeps no saved point of, is read from its own saved points.
  const stored = useStoredChildRecord(run?.view?.threadId, child, node?.localId);
  const runs = run?.view?.steps.filter((step) => step.nodeId === nodeId) ?? [];
  const record = child !== undefined ? child.record ?? stored.record : pass === undefined ? nodeRecord(run?.view, nodeId, checkpoint) : runs[pass - 1];
  // Compare this occurrence's state, not the selected strip point or a later node's checkpoint.
  const checkpoints = run?.checkpoints ?? [];
  const afterIndex = record === undefined || record.kind === "input" || child !== undefined ? -1
    : checkpoints.findIndex((item) => item.phase === "after_superstep" && item.superstep === record.superstep);
  const after = checkpoints[afterIndex];
  // How the run of the step shown went: an earlier run's own, never the newest run's (its mark, and whether a cancel cut it).
  const status = child !== undefined ? child.status : run === undefined ? undefined : shownStatus(run, nodeId, record);
  const calling = node !== undefined && (node.kind === "agent" || node.kind === "tool");
  const parent = useParentRun(run);
  // A fork's later step that read a value the fork's edit changed: Why says so, with the change one click away.
  const fork = useForkChanges(run?.view, useConnection());
  const readChange = record === undefined || child !== undefined ? undefined : fork.readBy(record);
  const editedIds = run?.view?.lineage?.editedNodeIds ?? [];
  const editedStep = readChange === undefined ? undefined : editedIds.find((id) => readChange.key.startsWith(`${id}.`));
  const editedNode = editedStep === undefined ? undefined : graph?.nodes.find((item) => item.id === editedStep);
  const pair = fork.pair;
  // The fields the edit set, new values marked, under It was given (also one its short summary leaves out), then that it used them.
  const edited = readChange === undefined ? undefined : <>
    {changedFields(readChange, fork.before, editedIds).map((field) => (
      <p key={field[0]} className="step-view-text">Edited {field[0]}: <EditedValue label={field[0]} text={editedValue(field)} /></p>
    ))}
    <p className="step-view-edited" data-testid="step-edited-from">
      Uses the value edited in {editedStep === undefined ? "this fork" : editedNode === undefined ? editedStep : nodeName(editedNode)}
      {pair !== undefined && <>{" ·\u00a0"}<button type="button" className="link-button" data-testid="step-given-edited" aria-label="See what changed: compare the saved points before and after the edit"
        onClick={() => openCompare(pair)}>See what changed</button></>}
    </p>
  </>;
  // What it did starts with the fields the edit set that its output holds (the step edited, or a later one that used
  // the edit), so it says what See what changed says even where its summary reads another field of the record.
  const ownEdit = record !== undefined && child === undefined && record.status === "succeeded" && editedIds.includes(nodeId);
  const didEdit = record === undefined || (!ownEdit && readChange === undefined) ? undefined : <>
    {fork.changes.filter((change) => (ownEdit && change.key.startsWith(`${nodeId}.`)) || change === readChange)
      .flatMap((change) => shownEdit(record.output, change, fork.before, editedIds)).map((field) => (
        <p key={field[0]} className="step-view-text" data-testid="step-did-edited">
          {ownEdit ? "Edited" : "Returned the edited"} {field[0]}: <EditedValue label={field[0]} text={editedValue(field)} />
        </p>
      ))}
  </>;
  // How long, which attempt, and where a version's step came from ("taken from run 1, edited in this fork").
  const meta = record === undefined ? undefined : [
    graphStepValues(record)?.timed === false ? "" : (child === undefined && pass === undefined ? time : undefined) ?? stepDuration(record),
    graphStepValues(record) !== undefined && runs.length > 1 ? `run ${runs.indexOf(record) + 1} of ${runs.length}` : "", (record.attempts ?? 1) > 1 || record.status === "failed" ? attemptLine(record, node).toLowerCase() : "",
    child !== undefined ? "" : footOrigin(recordOrigin(run?.view?.lineage, record), parent)
  ].filter((part) => part !== "").join(" · ");
  const about = node === undefined || graph === undefined ? undefined : aboutLine(node, graph);
  const wentTo = node?.kind !== "decision" || graph === undefined || after === undefined ? [] : routesTaken(graph, nodeId, after.matchedEdgeIds);
  // What the ⋯ shows, reset when another step is shown.
  const [raw, setRaw] = useState(false);
  const [settings, setSettings] = useState(false);
  // Whether What changed in this step is shown, for the saved point it was opened on.
  const [changesOf, setChangesOf] = useState<string>();
  // Whether the ⋯ menu is open: its Replay from here item is then the one in view, so the panel's is not shown.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { setRaw(false); setSettings(false); setChangesOf(undefined); }, [nodeId, record?.superstep]);
  const gear = useHasNodeGear(entryId, nodeId) && !readOnly;
  const rerun = !readOnly && runAgain !== undefined && run?.view !== undefined && !isRunExecuting(run.status)
    && node !== undefined && Object.hasOwn(node, "parentId") && node.parentId === null
    && nodeForkPoints(run, nodeId, node.kind, checkpoint).replay < 0 ? () => runAgain(run.runId) : undefined;
  const compareHere = run !== undefined && after !== undefined && afterIndex > 0
    ? () => openCompare({ left: { runId: run.runId, checkpointId: checkpoints[afterIndex - 1]!.id }, right: { runId: run.runId, checkpointId: after.id } }) : undefined;
  // The first step's saved point too: it holds what the run was given.
  const stateAt = run === undefined || record === undefined || child !== undefined ? -1
    : stepCheckpoints(run).findIndex((item) => item.phase === "after_superstep" && item.superstep === record.superstep);
  const pointKey = after === undefined ? undefined : `${run?.runId}:${after.id}`;
  const changesShown = pointKey !== undefined && changesOf === pointKey;
  const changed = after !== undefined && (diffState(checkpoints[afterIndex - 1]?.state, after.state)?.length ?? 0) > 0;
  const menu: StepMenuItem[] = [
    ...(changed ? [{ id: "changes", label: changesShown ? "Hide what changed in this step" : "Show what changed in this step", testId: "step-view-changes", select: () => setChangesOf(changesShown ? undefined : pointKey) }] : []),
    ...(compareHere === undefined ? [] : [{ id: "compare", label: "Compare before and after", testId: "step-view-compare", select: compareHere }]),
    ...(stateAt < 0 || openState === undefined ? [] : [{ id: "state", label: "Show the whole state after this step", testId: "step-view-state", select: () => openState(stateAt) }]),
    ...(record === undefined ? [] : [{ id: "raw", label: raw ? "Hide raw events" : "Show raw events", testId: "step-view-raw-toggle", select: () => setRaw(!raw) }]),
    ...(gear ? [{ id: "settings", label: settings ? "Hide settings for this step" : "Settings for this step", testId: "step-view-settings", select: () => setSettings(!settings) }] : []),
    ...(readOnly ? [] : moreMenu)
  ];
  // The verbs on what it did: right under it, so a long step never pushes them out of reach.
  const verbs = (
    <div className="step-view-actions">
      <NodeForkActions run={run} graph={graph} readOnly={readOnly} openFork={openFork} nodeId={nodeId} checkpoint={checkpoint} stepView menuOpen={menuOpen} />
      {!readOnly && run !== undefined && record !== undefined && child === undefined && <AddToDataset entryId={entryId} runId={run.runId} nodeId={nodeId} superstep={record.superstep} />}
    </div>
  );
  return (
    <section className="step-view" data-testid="step-view" data-node-id={nodeId} aria-label={`${name}, a step of the chat`}>
      <header className="step-view-head">
        <button type="button" className="text-button" onClick={close} data-testid="step-view-back">← Chat</button>
        {where !== undefined && <span className="step-view-where quiet" data-testid="step-view-where">{where}</span>}
        {run !== undefined ? <StepLink route={{
          // The comparison over the page is no part of the step: with it the ⋯ would be made anew as Compare opens, and focus lost.
          ...(route ?? { kind: "entry" as const, entryId, xray: 0 }), compare: undefined, runId: run.runId, nodeId,
          step: stepIndex === undefined ? undefined : stepIndex + 1, tab: callsOpen ? "calls" : undefined, view: "graph"
        }}>
          {(copy) => <StepMenu items={[...menu, { id: "copy-link", label: "Copy link to this step", testId: "step-copy-link", select: copy }]} onOpenChange={setMenuOpen}>
            <NodeForkActions run={run} graph={graph} readOnly={readOnly} openFork={openFork} nodeId={nodeId} checkpoint={checkpoint} edit={false} menu />
            {rerun !== undefined && <>
              <button type="button" role="menuitem" className="turn-menu-item" data-testid="step-run-again"
                aria-describedby="step-run-again-description" onClick={rerun}>Run again from the beginning</button>
              <p id="step-run-again-description" className="quiet" style={{ maxWidth: "32ch", margin: "4px 10px 8px" }}>
                Reruns the whole turn from its stored input, including every entry node, not just this step. Any side effects happen again.
              </p>
            </>}
          </StepMenu>}
        </StepLink> : <StepMenu items={menu} />}
      </header>
      <h2 className="step-view-title" tabIndex={-1} ref={title} data-testid="step-view-title">
        <span>{name}</span>
        {node !== undefined && <span className="node-kind">{kindWord(node.kind)}</span>}
        {status !== undefined && <StatusMark look={NODE_STATUS_LOOK[status]} compact />}
      </h2>
      {meta !== undefined && meta !== "" && <p className="step-view-meta quiet" data-testid="step-view-meta">{meta}</p>}
      {record === undefined && (
        <p className="quiet" data-testid="step-view-not-run">{status === "running" ? "Running now." : status === "paused" || run?.status === "paused" ? "Waiting to run: the run is paused before it."
          : child !== undefined && status !== "not-run" ? stored.reading ? "Reading what it was given and returned…" : "What it was given and returned was not kept."
          : status === "interrupted" ? "It was at work when this turn was cut off. What it had done by then was not kept."
          : "Not run in this turn."}{about === undefined ? "" : ` ${about}.`}</p>
      )}
      {/* Before it runs: what it is, as declared (its agent's instructions, tools and handoffs, its tool, its retries). */}
      {record === undefined && node !== undefined && graph !== undefined && (
        <Part title="What it is" testId="step-about"><NodeAbout node={node} graph={graph} plain /></Part>
      )}
      {run !== undefined && calling && (
        <CallingParts run={run} node={node} nodeId={nodeId} record={record} child={child} cancelled={status === "cancelled"} callsOpen={callsOpen} openRunCalls={openRunCalls}
          verbs={verbs} raw={raw} onTry={onTry} tryOff={tryOff} tryRefusal={tryRefusal} tryShown={tryShown} asked={asked} edited={edited} didEdit={didEdit}
          may={node?.kind === "agent" && graph !== undefined ? <TeamAgentMay node={node} entryId={graph.entryId} /> : undefined} />
      )}
      {run !== undefined && !calling && record !== undefined && (
        <StepParts node={node} record={record} rows={[]} failedState={failedStateOf(run, record)} cancelled={status === "cancelled"} verbs={verbs} raw={raw} edited={edited} didEdit={didEdit}
          started={inputStarter(run, record)} wentTo={wentTo} />
      )}
      {after !== undefined && <StateDiff key={pointKey} before={checkpoints[afterIndex - 1]?.state} after={after.state} shown={changesShown} />}
      {record === undefined && verbs}
      {settings && gear && <NodeGear entryId={entryId} nodeId={nodeId} />}
    </section>
  );
}

type Node = NonNullable<StudioGraphDocument["nodes"][number]>;


/** A grandchild step's record from its run's own saved points (threads/stored-child.ts, loaded when first needed). */
function useStoredChildRecord(threadId: string | null | undefined, child: ChildStep | undefined, localId: string | undefined): { readonly record: NodeStepRecord | undefined; readonly reading: boolean } {
  const { connection } = useConnection();
  const at = child?.record === undefined ? child?.stored : undefined;
  const key = at === undefined || typeof threadId !== "string" || localId === undefined ? undefined : JSON.stringify([threadId, at.namespace, at.runId, localId]);
  const [found, setFound] = useState<{ readonly key: string; readonly record?: NodeStepRecord }>();
  useEffect(() => {
    if (key === undefined) return;
    const [thread, namespace, runId, step] = JSON.parse(key) as string[];
    let active = true;
    void import("../threads/stored-child.js").then(({ storedChildState, storedStep }) => connection.call((api) => storedChildState(api, thread!, namespace!, runId!))
      .then((state) => storedStep(state, step!) as NodeStepRecord | undefined))
      .then((record) => { if (active) setFound(record === undefined ? { key } : { key, record }); }, () => { if (active) setFound({ key }); });
    return () => { active = false; };
  }, [connection, key]);
  const done = found !== undefined && found.key === key;
  return { record: done ? found.record : undefined, reading: key !== undefined && !done };
}

/**
 * An agent's or a tool's step: its calls are read (and followed while the turn runs) for Why and What it used, and listed
 * whole under "LLM calls (N)" (a tool step: "Calls (N)"), each open, as the trace has them. Why, What it used and the call
 * Try this call opens first are the run shown's own calls; an agent's list is every run's, as the story's row lists them.
 */
function CallingParts({ run, node, nodeId, record, child, cancelled, openRunCalls, verbs, raw, onTry, tryOff, tryRefusal, tryShown, asked, edited, didEdit, may }: {
  readonly run: RunModel; readonly node: Node | undefined; readonly nodeId: string; readonly record: NodeStepRecord | undefined;
  /** A node of an open child graph: its calls are the child run's, made while its record ran. */
  readonly child: ChildStep | undefined;
  /** A cancel stopped the run of the step shown. */
  readonly cancelled: boolean;
  readonly callsOpen: boolean; readonly openRunCalls: ((runId: string) => void) | undefined; readonly verbs: ReactNode; readonly raw: boolean;
  readonly onTry: ((callId: string) => void) | undefined; readonly tryShown: boolean; readonly asked: AskedCall | undefined;
  readonly tryOff: string | null; readonly tryRefusal: string | undefined;
  readonly edited: ReactNode; readonly didEdit: ReactNode; readonly may: ReactNode;
}): ReactElement {
  const status = run.nodes[nodeId];
  const inside = child === undefined ? undefined : { localId: node?.localId ?? nodeId, record, ns: child.ns };
  const calls = callsInside(useNodeCalls(run.runId, inside?.localId ?? nodeId, LIVE.has(run.status), `${run.status}:${status ?? ""}`, inside?.ns), inside);
  const rows = calls.calls?.calls ?? [];
  // The run shown's own calls (a step that ran more than once has every run's in `rows`).
  const own = record === undefined || child ? rows : recordCalls(rows, run.view, record);
  // A tool's step in a loop lists the call of the round shown; Timing lists every round's. A call asked for elsewhere is always in the list.
  const round = node?.kind === "tool" && own.length > 0 && own !== rows && (asked === undefined || own.some((row) => row.call.callId === asked.callId));
  const listed = round ? { ...calls, calls: { ...calls.calls!, calls: own } } : calls;
  // The call the step's output came from is the one Try this call opens first (§6.6); its list's other calls are one select away there.
  const last = outputCall(own);
  const box = useRef<HTMLDivElement>(null);
  // The asked call is marked in every newer list of a run that goes on; the last one asked is the only one marked.
  const recorded = record !== undefined; // the list stands in another place of the page from then on, without its mark
  useEffect(() => {
    if (calls.calls === undefined) return;
    const target = asked === undefined ? undefined : box.current?.querySelector<HTMLElement>(`[data-call-id="${CSS.escape(asked.callId)}"]`);
    for (const marked of box.current?.querySelectorAll("[data-asked]") ?? []) if (marked !== target) marked.removeAttribute("data-asked");
    if (asked === undefined || target == null) return;
    target.setAttribute("data-asked", "true");
    if (asked.reached) return;
    asked.reached = true;
    target.scrollIntoView({ block: "start" });
  }, [asked, calls.calls, recorded]);
  useEffect(() => {
    if (onTry === undefined || last === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || event.key !== "p" || event.metaKey || event.ctrlKey || event.altKey || !keysReach(box.current)) return;
      if (target !== null && target.closest("input, textarea, select, [contenteditable=true]") !== null) return;
      event.preventDefault();
      onTry(last.call.callId);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onTry, last]);
  const list = (
    <div className="step-view-calls" ref={box} data-testid="step-view-calls">
      <h3 className="step-view-part-title" data-testid="step-view-calls-heading">{callsHeading(node?.kind, listed.calls?.calls)}</h3>
      {(onTry !== undefined || tryOff !== null) && tryShown && last !== undefined && (
        <TryCallButton onTry={() => onTry?.(last.call.callId)} refused={tryOff} refusal={tryRefusal} />
      )}
      <NodeCalls run={run} nodeId={nodeId} state={listed} openParent={openRunCalls} expanded inside={inside} />
    </div>
  );
  // Before the step has a record (it runs now, or has not run yet) its calls are listed all the same.
  if (record === undefined) return list;
  return <StepParts node={node} record={record} rows={own} extra={list} failedState={failedStateOf(run, record)} cancelled={cancelled} verbs={verbs} raw={raw} edited={edited} didEdit={didEdit}
    started={inputStarter(run, record)} may={may} />;
}

interface RouteTaken { readonly id: string; readonly to: string; readonly when: string | undefined }

/** The ways a decision took at its saved point: the step each leads to and the condition that led there, in the map's words. */
function routesTaken(graph: Pick<StudioGraphDocument, "nodes" | "edges">, nodeId: string, matched: readonly string[]): readonly RouteTaken[] {
  return graph.edges.filter((edge) => edge.source === nodeId && matched.includes(edge.id)).map((edge) => {
    const to = graph.nodes.find((node) => node.id === edge.target);
    return { id: edge.id, to: to === undefined ? edge.target : nodeName(to), when: edgeText(edge)?.full };
  });
}

/** The state when a failed step failed (its `failed` checkpoint, else the one before), for Show raw events. */
function failedStateOf(run: RunModel, record: NodeStepRecord): unknown {
  return record.status === "failed" ? failureState(run.checkpoints, record)?.state : undefined;
}

/** Who started the run, for its input step's Why (the input is what that caller sent); undefined for any other step or a run with no stamp. */
function inputStarter(run: RunModel, record: NodeStepRecord): { readonly runId: string; readonly starter: StudioRunStarter } | undefined {
  const starter = record.kind === "input" ? run.view?.startedBy : undefined;
  return starter === undefined ? undefined : { runId: run.runId, starter };
}

/** Why a value of a graph's step is not shown (run/graph-steps.ts); undefined for one that is there. */
function notKept(what: "given" | "returned", known: KeptValue | undefined): string | undefined {
  const value = what === "given" ? "What it was given" : "What it returned";
  switch (known) {
    case "long": return `${value} is not kept: it was too long.`;
    case "off": return `${value} is not kept: content capture is off (--content-lane=off).`;
    case "missing": return `${value} is not kept.`;
    case "reading": return `Reading ${what === "given" ? "what it was given" : "what it returned"}…`;
    default: return undefined;
  }
}

/** What it did (with the verbs under it), Why, What it used, and the raw record when the ⋯ shows it. */
function StepParts({ node, record, rows, extra, failedState, cancelled = false, verbs, raw, edited, didEdit, started, wentTo = [], may }: {
  readonly node: Node | undefined; readonly record: NodeStepRecord; readonly rows: readonly StudioNodeCall[]; readonly extra?: ReactNode;
  readonly failedState?: unknown;
  /** A cancel stopped it (the turn's own words; its record says failed, with the cancel as its error). */
  readonly cancelled?: boolean;
  readonly verbs: ReactNode;
  /** Show raw events is on (the step view's ⋯). */
  readonly raw: boolean;
  /** In a fork: the fields its edit set in what it was given, and that it used them. */
  readonly edited?: ReactNode;
  /** In a fork: the fields its edit set that its output holds, first under What it did. */
  readonly didEdit?: ReactNode;
  /** The input step's caller (inputStarter), said under Why. */
  readonly started?: { readonly runId: string; readonly starter: StudioRunStarter } | undefined;
  /** Where a decision sent the turn, and on which condition. */
  readonly wentTo?: readonly RouteTaken[];
  /** What an agent has beside what it used: its tools and whom it may hand work to. */
  readonly may?: ReactNode;
}): ReactElement {
  const declaredModel = typeof node?.config?.model === "string" ? node.config.model : undefined;
  const used = usedWords(rows, declaredModel);
  const told = node?.kind === "agent" ? toldText(rows) : undefined;
  const given = (node?.kind === "agent" ? givenByCall(rows) : node?.kind === "tool" ? calledWith(rows) : undefined) ?? inputWords(record.input);
  const tool = node?.kind === "tool" && typeof node.config?.tool === "string" ? node.config.tool : undefined;
  const lost = notKept("given", graphStepValues(record)?.given);
  return (
    <>
      <Part title="What it did" testId="step-did">
        {!cancelled && record.status !== "failed" && didEdit}
        {!cancelled && record.status !== "failed" && wentTo.map((route) => (
          <p key={route.id} data-testid="step-went-to">Went to <strong>{route.to}</strong>{route.when === undefined ? "" : `: ${route.when}`}</p>
        ))}
        {cancelled ? <p className="quiet" data-testid="step-did-cancelled">Stopped before it finished.</p>
          : record.status === "failed" ? <p className="problem" data-testid="step-did-error">{record.error ?? "It failed."}</p>
          : record.status === "waiting" && graphStepValues(record) !== undefined ? <p className="quiet">It has returned nothing yet: it waits for you.</p>
          : notKept("returned", graphStepValues(record)?.returned) !== undefined ? <p className="quiet" data-testid="step-returned-not-kept">{notKept("returned", graphStepValues(record)?.returned)}</p>
          : answerShape(record.output).kind === "empty" ? <p className="quiet">It returned nothing.</p>
            : <AnswerBody output={withStepLabel(record.output, node === undefined || !DECISION_KINDS.has(node.kind) ? undefined : nodeName(node))} whole />}
      </Part>
      {verbs}
      {(told !== undefined || given !== undefined || edited !== undefined || started !== undefined || lost !== undefined) && (
        <Part title="Why" testId="step-why">
          {lost !== undefined && <p className="quiet" data-testid="step-given-not-kept">{lost}</p>}
          {told !== undefined && <Told text={told} />}
          {(given !== undefined || edited !== undefined) && (
            <Said label={tool !== undefined ? "It was called with" : "It was given"} text={given} testId="step-given">{edited}</Said>
          )}
          {started !== undefined && <StartedByLine runId={started.runId} starter={started.starter} className="step-started-by quiet" testId="step-started-by" />}
        </Part>
      )}
      {(used.model !== undefined || used.tools.length > 0 || tool !== undefined) && (
        <Part title="What it used" testId="step-used">
          {tool !== undefined && <p>Tool {tool}</p>}
          {used.model !== undefined && <p data-testid="step-used-model">{used.model}</p>}
          {used.tools.length > 0 && <ul className="step-view-tools">{used.tools.map((line, index) => <li key={index}>{line}</li>)}</ul>}
          {may}
        </Part>
      )}
      {extra}
      {raw && (
        <RawEvents text={JSON.stringify({ step: record, calls: rows, ...(failedState === undefined ? {} : { stateWhenFailed: failedState }) }, null, 2)} />
      )}
    </>
  );
}

/** The step's raw record. Opened from the menu at the top of the step, it stands under all the rest: the reader is taken to it. */
function RawEvents({ text }: { readonly text: string }): ReactElement {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView({ block: "start" });
  }, []);
  return (
    <section className="step-view-part" data-testid="step-raw" aria-label="Raw events">
      <h3 className="step-view-part-title" tabIndex={-1} ref={title} data-testid="step-raw-title">Raw events</h3>
      {/* Laid out in full (it wraps), never a box that scrolls: no extra Tab stop, nothing a keyboard cannot reach. */}
      <pre className="value step-view-raw-record" data-testid="step-view-raw" aria-label="The step's raw record">{text}</pre>
    </section>
  );
}

/** An edited value, marked; a long one is clamped with Show all, as a saved point's long values are. */
export function EditedValue({ label, text }: { readonly label: string; readonly text: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const { head, clamped } = clampText(text);
  const mark = <mark className="edit-mark">{open || !clamped ? text : head}</mark>;
  if (!clamped) return mark;
  return <>{mark}{" "}<button type="button" className="link-button step-edited-more" data-testid="step-edited-more" aria-expanded={open}
    aria-label={`${open ? "Show less of" : "Show all of"} the edited ${label}`} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button></>;
}

function Part({ title, testId, children }: { readonly title: string; readonly testId: string; readonly children: ReactNode }): ReactElement {
  return (
    <section className="step-view-part" data-testid={testId}>
      <h3 className="step-view-part-title">{title}</h3>
      {children}
    </section>
  );
}

function Said({ label, text, testId, children }: { readonly label: string; readonly text: string | undefined; readonly testId: string; readonly children?: ReactNode }): ReactElement {
  return (
    <div className="step-view-said" data-testid={testId}>
      <p className="step-view-label quiet">{label}</p>
      {text !== undefined && <p className="step-view-text">{text}</p>}
      {children}
    </div>
  );
}

/**
 * Its instructions, whole and wrapped: what the model was told is what a reader of Why? must judge (calm rule 15; §6.6
 * shows the system prompt expanded for a step that ran), and a fold would add a control to the step view (rule 14).
 */
function Told({ text }: { readonly text: string }): ReactElement {
  return (
    <div className="step-view-said" data-testid="step-told">
      <p className="step-view-label quiet">It was told</p>
      <p className="step-view-text">{text}</p>
    </div>
  );
}
