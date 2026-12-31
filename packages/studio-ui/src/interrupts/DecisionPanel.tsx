// The DECISION panel (UX spec §3.2, §4.11): no tabs, one decision at a time. One line says what asks and why;
// then the approval or wait form (a wait shows what it asked with, read only, above its answer), or Continue from
// breakpoint, shown only where the run bar would offer Review or Continue for the run. When the run waits on more than one decision, the others are one click away
// and each is decided on its own; two or more approvals at one waiting checkpoint can also be approved together (Approve all N; tool calls stay one by one). A decision already made (here, in another tab or through the API) replaces
// the form with "Decided by … at …: Approved" and a link to its entry in the run record; no error styling.
// The run's earlier decisions are read through the shared reread admission: while they are read the panel says so,
// and a read that failed says so with Read again, whether or not a decision is also shown.

import { Suspense, useCallback, useEffect, useRef, useState, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import {
  listInterrupts, resolveInterrupt, type StudioInterrupt, type StudioInterruptResolution
} from "@omega/studio-protocol/client";
import { useRereadAdmission } from "../app/reread-admission.js";
import { AWAY_LANDMARKS, useFocusCustody, type FocusTabOrder } from "../app/focus-custody.js";
import { toolProblemsOf, type JsonRecord } from "../calls/tool-decision.js";
import type { Json as JsonValue } from "../state/json-patch.js";
import type { PanelProps } from "../app/registry.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { problemLine } from "../deployment/stop-words.js";
import { PanelFrame } from "../run/PanelFrame.js";
import { runActionFor } from "../run/RunBar.js";
import { displaySafe } from "../text/display-safe.js";
import { Text, DisplayDiv } from "../text/display-leaf.js";
import { answerProblemsOf, decidedFrom, decidedLine, decisionName, problemText } from "./decision-words.js";
import { pausedNodes, pausedNodeTitle } from "./paused-nodes.js";
import { humanize, nodeTitle } from "../story/step-rows.js";
import { ApprovalForm, ToolDecisionForm, WaitForm, waitCommandFor } from "./DecisionForms.js";
import { approvable, useDecideAll } from "./useDecideAll.js";
import { answerable } from "./answer-all.js";
import { useAnswerAll } from "./useAnswerAll.js";
import { asksQuestions } from "./approval-calls.js";
import { askedNow, clearDrafts, useDraftCameFrom } from "./kept-drafts.js";
import { StartedAnew, UnsentBeforeAll } from "./UnsentChanges.js";
import { WaitingLine } from "./WaitingLine.js";
import { markDecidedHere, unmarkDecidedHere } from "./decided-here.js";
import { COMMAND_SENT_WORDS, resumeRequestFor, type LangGraphCommandInput } from "./command-input.js";
import { openStudioDrawer } from "./drawer-events.js";
import { useWaiting } from "../changes/ProjectProvider.js";
import { refusedReason as callerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { DecisionRefusal, refusedLineId, refusedProps } from "./decision-refused.js";
import { resolveRequestOf } from "./useDecide.js";
import { awaited } from "../run/reader-words.js";
import "./interrupts.css";

// Answer all is opened on few visits, so its form (with the schema form and Command editor it brings) loads the first time it opens.
const AnswerAllForm = lazyPart("Answer all", () => import("./AnswerAllForm.js").then((found) => found.AnswerAllForm));
const ASKS = { approval: "needs approval", wait: "needs an answer", breakpoint: "is where the run paused", tool: "wants to run" } as const;
// PanelFrame's actual overlay Tab handler queries descendant [tabindex] and excludes negative indices.
// The history group is a descendant, not the modal root. Restore its original attribute on release.
const historyTabOrder: FocusTabOrder = {
  registerStop(node) {
    const before = node.getAttribute("tabindex");
    node.setAttribute("tabindex", "0");
    return () => { if (before === null) node.removeAttribute("tabindex"); else node.setAttribute("tabindex", before); };
  }
};

export function DecisionPanel({ runId, run, graph, close, readOnly, onRunChanged, inline = false }: PanelProps & {
  /** Observed execution keeps the decision beside its request evidence, never in a full-screen side panel. */
  readonly inline?: boolean;
}): ReactElement | null {
  const waiting = useWaiting();
  const { connection } = useConnection();
  const historyRegion = useRef<HTMLDivElement>(null);
  const historyFocus = useFocusCustody({
    container: { get element() { return historyRegion.current; }, tabOrder: historyTabOrder },
    landmarks: AWAY_LANDMARKS
  });
  const [historyFocused, setHistoryFocused] = useState(false);
  // A decision made here is not offered again while the change stream has yet to say so.
  const pending = waiting.pending.filter((item) => item.runId === runId && waiting.known[item.id]?.status !== "resolved");
  // The run's decisions made before this page looked (the live list holds only what is pending, and what changed since).
  const mine = Object.values(waiting.known).filter((item) => item.runId === runId).map((item) => `${item.id}:${item.status}:${item.updatedAt}`);
  // listInterrupts has no signal option. The primitive still retires/settles custody synchronously and rejects late results.
  const requestHistory = useCallback((api: Parameters<typeof listInterrupts>[0]) => runId === undefined
    ? Promise.resolve([] as readonly StudioInterrupt[])
    : listInterrupts(api, { runId, status: "all" }).then((result) => result.interrupts), [runId]);
  const history = useRereadAdmission<StudioInterrupt>({ entity: `decisions:${runId ?? ""}`,
    target: JSON.stringify([runId ?? null, mine.sort()]), request: requestHistory });
  useEffect(() => { history.reread(); }, [history.reread]);
  const historyState = history.projection.state;
  // The primitive alone owns admitted display through supersession and replacement loading.
  const historyRows = history.projection.retained ?? [];
  const seen = new Map<string, StudioInterrupt>();
  for (const item of [...historyRows, ...Object.values(waiting.known)]) {
    const before = seen.get(item.id);
    if (item.runId === runId && (before === undefined || before.updatedAt <= item.updatedAt)) seen.set(item.id, item);
  }
  const decided = [...seen.values()].filter((item) => item.status === "resolved").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const decidedIds = decided.map((item) => item.id).join("\u0001");
  // A decided question has no draft left to keep.
  useEffect(() => { clearDrafts(decidedIds === "" ? [] : decidedIds.split("\u0001")); }, [decidedIds]);
  const all = useDecideAll();
  const batch = approvable(pending);
  const answerAll = useAnswerAll();
  const waits = answerable(pending);
  const [answeringAll, setAnsweringAll] = useState(false);
  const answeringHere = answeringAll && waits.length > 1;
  const [chosen, setChosen] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
  // Waits answered here with a Command whose resume the run took: not offered again while the run carries on.
  const [resumedIds, setResumedIds] = useState<ReadonlySet<string>>(new Set());
  const [lost, setLost] = useState<{ readonly id: string; readonly resolution: StudioInterruptResolution } | undefined>();
  const decision = useRef<HTMLDivElement | null>(null);
  const decisionRef = useCallback((node: HTMLDivElement | null) => {
    decision.current = node;
    historyFocus.control("history-decision")(node);
  }, [historyFocus]);
  const current: StudioInterrupt | undefined = seen.get(askedNow(chosen, pending) ?? "") ?? pending[0] ?? decided[0];
  // A draft that was carried here opens its form anew, with it.
  const formKey = `${current?.id ?? ""}:${useDraftCameFrom(current?.id) ?? ""}`;
  useEffect(() => { setProblem(undefined); setProblems(new Map()); }, [current?.id]);
  useEffect(() => {
    // Initial/live decisions and explicit choice keep their existing focus behavior. History completion itself
    // never owns focus: custody handled the removed read control, even if the person later moves within this region.
    if (current === undefined || (current.id !== chosen && waiting.known[current.id] === undefined)) return;
    decision.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);

  // A caller whose list refuses running resumes nothing here: every decision button is off, and the panel says why once.
  const refusedReason = callerRefusal(connection.info, "run");
  const refusal = refusedReason === null || current === undefined ? null : { reason: refusedReason, line: refusedLineId(current.id) };
  const off = refusedProps(refusal);
  const decide = (decision: "approve" | "reject" | "answer" | "continue" | "respond", reason: string, answer?: JsonValue, edits?: JsonRecord,
    calls?: Readonly<Record<string, boolean>>, response?: string) => {
    if (current === undefined || busy || refusal !== null) return;
    setBusy(true); setProblem(undefined); setProblems(new Map());
    const request = resolveRequestOf(decision, reason, answer, edits, calls, response);
    connection.call((api) => resolveInterrupt(api, current.id, request, { background: true })).then(
      (resolved) => { waiting.record(resolved.interrupt); setChosen(undefined); onRunChanged?.(); },
      (error: unknown) => {
        const winner = decidedFrom(error);
        if (winner !== undefined) { setLost({ id: current.id, resolution: winner }); onRunChanged?.(); return; }
        const answerProblems = answerProblemsOf(error) ?? toolProblemsOf(error);
        if (answerProblems !== undefined) setProblems(answerProblems); else setProblem(stopRefusalOf(error) ?? problemText(error));
      }
    ).finally(() => setBusy(false));
  };

  // An answer with a LangGraph Command (goto or update) is one resume of the run with that Command: the route that takes
  // one. The interrupt's row is resolved by that resume, and the change stream says so.
  const resumeWithCommand = (answer: JsonValue, command: LangGraphCommandInput) => {
    if (current === undefined || busy || refusal !== null) return;
    setBusy(true); setProblem(undefined); setProblems(new Map());
    const asked = current.id;
    markDecidedHere([asked]);
    connection.call((api) => api.resume(current.runId, resumeRequestFor(current, answer, command), { background: true })).then(
      () => { setResumedIds((ids) => new Set([...ids, current.id])); setChosen(undefined); onRunChanged?.(); },
      (error: unknown) => { unmarkDecidedHere([asked]); setProblem(stopRefusalOf(error) ?? problemText(error)); }
    ).finally(() => setBusy(false));
  };

  // A breakpoint's Continue is offered only where the run bar's own predicate would offer Review or Continue for the run;
  // anywhere else (the run executes, ended, or is not known yet) it is hidden, never shown disabled.
  const barAction = runActionFor(run?.status, { inputOpen: false, decisionOpen: false });
  const continuable = barAction === "review" || barAction === "continue";
  const resolution = current === undefined ? undefined : current.resolution ?? (lost?.id === current.id ? lost.resolution : undefined);
  const content = (
      <DisplayDiv ref={historyRegion} tabIndex={-1} role="group" aria-label={displaySafe("Decisions")} data-testid="decision-history-region" data-read-state={historyState}
        style={historyFocused ? { outline: "2px solid var(--focus)", outlineOffset: "2px" } : undefined}
        onFocusCapture={() => setHistoryFocused(true)}
        onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setHistoryFocused(false); }}>
        {historyState === "error" && (
          <p className="muted" role="status" data-testid="decision-history-failed">
            <Text value={displaySafe("Earlier decisions could not be read. ")} />
            <button ref={historyFocus.control("history-retry")} type="button" className="link-button" data-testid="decision-history-retry"
              onClick={() => { history.reread(); }}><Text value={displaySafe("Read again")} /></button>
          </p>
        )}
        {current === undefined && historyState === "loading" && <p className="muted" role="status"><Text value={displaySafe("Reading earlier decisions…")} /></p>}
        {current === undefined && historyState === "ready" && <p className="muted"><Text value={displaySafe(`Nothing waits for ${awaited()} on this run.`)} /></p>}
      {current !== undefined && (
        <DecisionRefusal.Provider value={refusal}>
        <div ref={decisionRef} className="decision" data-testid="decision" data-interrupt-id={current.id} data-kind={current.kind} tabIndex={-1}
          onClickCapture={(event) => { if (refusal !== null && (event.target as HTMLElement).closest("[data-refused]") !== null) { event.preventDefault(); event.stopPropagation(); } }}
          onSubmitCapture={(event) => { if (refusal !== null) { event.preventDefault(); event.stopPropagation(); } }}>
          <p className="decision-asks"><strong>{decisionName(current)}</strong> {ASKS[asksQuestions(current) ? "wait" : current.kind]} · {current.reason}</p>
          {current.kind === "breakpoint" && current.breakpoint !== null && pausedNodes(current.breakpoint) !== undefined && (
            <p className="muted" data-testid="decision-paused-nodes">
              <Text value={displaySafe(`Paused ${pausedNodes(current.breakpoint)!.side}: ${pausedNodes(current.breakpoint)!.ids.map((id) => pausedNodeTitle(graph, id)).join(", ")}`)} />
            </p>
          )}
          {pending.length > 1 && (
            <div className="decision-others" aria-label="Decisions this run waits for">
              {pending.map((item) => (
                <button key={item.id} type="button" className="link-button" aria-current={item.id === current.id} data-testid="decision-choice"
                  data-interrupt-id={item.id} onClick={() => setChosen(item.id)}>{decisionName(item)}</button>
              ))}
            </div>
          )}
          <WaitingLine open={pending} nameOf={decisionName} />
          {batch.length > 1 && !readOnly && (
            <div className="decision-actions">
              <button type="button" className="button" data-variant="secondary" data-testid="decision-approve-all" aria-busy={all.busy} {...off}
                onClick={() => all.approveAll(batch, () => { setChosen(undefined); onRunChanged?.(); })}>Approve all {batch.length}</button>
            </div>
          )}
          {batch.length > 1 && !readOnly && all.asking && refusal === null && <UnsentBeforeAll items={batch} nameOf={decisionName} keep={all.keepDeciding}
            approve={() => all.approveAll(batch, () => { setChosen(undefined); onRunChanged?.(); }, true)} />}
          {waits.length > 1 && !readOnly && !answeringHere && (
            <div className="decision-actions">
              <button type="button" className="button" data-variant="secondary" data-testid="decision-answer-all" {...off}
                onClick={() => setAnsweringAll(true)}>Answer all {waits.length}</button>
            </div>
          )}
          {answeringHere && !readOnly && (
            <Suspense fallback={<p role="status" data-testid="answer-all-loading">Opening Answer all…</p>}>
            <AnswerAllForm items={waits} busy={answerAll.busy} problems={answerAll.problems} command={waitCommandFor(graph, () => undefined)}
              cancel={() => setAnsweringAll(false)}
              send={(answers, command) => answerAll.answerAll(waits, answers, command, (ids, resumed) => {
                if (resumed) setResumedIds((now) => new Set([...now, ...ids]));
                setAnsweringAll(false); setChosen(undefined); onRunChanged?.();
              })} />
            </Suspense>
          )}
          {answerAll.problem !== undefined && <p className="problem" role="alert" data-testid="answer-all-error">{answerAll.problem}</p>}
          {all.problem !== undefined && <p className="problem" role="alert" data-testid="decision-all-error">{all.problem}</p>}
          {resolution !== undefined && <DecidedNote resolution={resolution} runId={current.runId} answered={asksQuestions(current)} />}
          {resolution === undefined && !readOnly && <StartedAnew id={current.id} />}
          {resolution === undefined && current.kind === "approval" && !readOnly &&
            <ApprovalForm key={formKey} interrupt={current} busy={busy} problems={problems} decide={decide} othersWaiting={Math.max(0, pending.filter((item) => item.id !== current.id).length)}
              othersNames={pending.filter((item) => item.id !== current.id).map(decisionName)} />}
          {resolution === undefined && current.kind === "wait" && current.input !== null && (
            <>
              <p className="field-label">Asked with (JSON)</p>
              <pre className="decision-value json-field" data-testid="decision-value">{JSON.stringify(current.input, null, 2)}</pre>
            </>
          )}
          {resolution === undefined && current.kind === "wait" && resumedIds.has(current.id) &&
            <p className="muted" data-testid="decision-sent">{COMMAND_SENT_WORDS}</p>}
          {resolution === undefined && current.kind === "wait" && !readOnly && !resumedIds.has(current.id) && !(answeringHere && waits.some((item) => item.id === current.id)) &&
            <WaitForm key={formKey} interrupt={current} busy={busy} problems={problems} decide={decide}
              command={waitCommandFor(graph, resumeWithCommand)} />}
          {resolution === undefined && current.kind === "breakpoint" && (readOnly
            ? <p className="muted">Continue in the run bar runs it from here.</p>
            : continuable && (
              <div className="decision-actions">
                <button type="button" className="button" data-variant="primary" data-testid="decision-continue" aria-busy={busy} {...off}
                  onClick={() => decide("continue", "")}>Continue from breakpoint</button>
              </div>
            ))}
          {resolution === undefined && current.kind === "tool" && !readOnly && (
            <ToolDecisionForm key={formKey} interrupt={current} busy={busy} problems={problems}
              decide={(decision, reason, edits, response) => decide(decision, reason, undefined, edits, undefined, response)} />
          )}
          {problem !== undefined && <p className="problem" role="alert" data-testid="decision-error">{problemLine("Something went wrong", problem)}</p>}
          {refusal !== null && <p id={refusal.line} data-testid="decision-refused"><RefusedNote reason={refusal.reason} /></p>}
          <p className="panel-foot">Decided in this Studio as local.</p>
        </div>
        </DecisionRefusal.Provider>
      )}
      </DisplayDiv>
  );
  // An empty observed run needs no decision section; keep resolved receipts visible without covering the timeline. A
  // history still being read or that could not be read is not an empty run: the section stays to say so.
  // Keep a focused recovery destination after an empty reread; once focus leaves, ordinary inline empty stays hidden.
  if (inline) return current === undefined && historyState === "ready" && !historyFocused ? null : (
    <section aria-label="DECISION" data-testid="decision-panel">
      <h2 className="panel-title">DECISION</h2>
      {content}
    </section>
  );
  return <PanelFrame title="DECISION" close={close} testId="decision-panel">{content}</PanelFrame>;
}

function DecidedNote({ resolution, runId, answered }: { readonly resolution: StudioInterruptResolution; readonly runId: string; readonly answered: boolean }): ReactElement {
  return (
    <div className="decided" data-testid="decided" data-receipt-id={resolution.receiptId}>
      <p>{decidedLine(resolution, answered)}{resolution.reason === null ? "" : ` · ${resolution.reason}`}</p>
      <button type="button" className="link-button" data-testid="decided-receipt" onClick={() => openStudioDrawer("audit", resolution.receiptId, runId)}>
        See it in the run record
      </button>
    </div>
  );
}
