// A turn's step rows (STUDIO-10X §6.4 item 3): one concern, pure. One row per step the turn ran, in the order it ran,
// named by the node's label (or its id, humanized); the input and the answer are not steps (the turn shows them).
// Time a person took is its own row ("Approved by you · 14:02 · 4.1 s"), placed before the step that asked, so model
// time and human time never mix; a question withdrawn when the turn stopped ("Withdrawn") and a pause point the turn
// stopped at ("Paused") are rows too, for the turn's "waiting for you" counts their time. The one exception is the
// question a Stop withdrew while its step waited: the step stopped under it, so that step's own row (still named by its
// node, "Policy approval") carries it, with when it was withdrawn and the person's time, never in the step's own time
// ("withdrawn when you stopped · 2:30 PM · 0.9 s waiting for you"), and no row of its own reads like a step called
// Withdrawn. Only a question withdrawn while the attempt the row shows ran: one an earlier stop withdrew (a save, then
// Continue, then Stop) keeps its own "Withdrawn" row. Of an attempt only the stream told of (no record of it yet), the
// Stop's questions are those withdrawn after the view the page holds was written (the Stop came after it), or, once
// the view says the turn ended, at that end: they are on its row from the moment of the Stop, never a row of their own
// first. Two questions one Stop withdrew under one step are both on its row ("write_file, delete_file withdrawn when you
// stopped"; "write_file ×2 …" for two calls of one tool), with the person's time they took together. In a loop the
// Stop's question goes on the row of the pass it stopped (the step's latest), never before an earlier pass. A step a version took from
// the run it came from is Reused (↺): it ran there, so it has no time here. Each row's time is the server's figure for
// the execution of the step the run's record shows (run totals, shownSteps); a row has no time while the server has
// not said one, nor a step cut short (how long it ran is not known). A cancel aborts the step that was running: the
// runner records that attempt as failed with the cancel's own error (`isStudioCancelledStep`), the story as Cancelled,
// as the map does (run-model.ts); a step that failed for its own reason stays Failed in a cancelled turn too. A step waiting for a person is its own row's word ("Waiting for you"), so a pending decision adds a
// wait row only for a step the record does not show yet. A decided wait sits right before the step that asked, from
// the moment it is decided, whatever that step's record says meanwhile, so the two rows never change places while the run resumes; and a step whose record still
// says it waits, once nothing waits for it and the run runs again, reads Running (it is resuming), never "Waiting for
// you" beside its own "Approved by you". A step the stream says ran shows the moment it says so, Done included, and keeps its place
// while the view (read after each checkpoint) catches up: the stream's executions (a node in one superstep) that the
// view has no record of yet follow the view's records, in the order they started. A step that waited for a person and
// was then resumed is one step: its waiting record gives way to the record (or execution) that resumed it, so it is
// never also shown "Waiting for you". Nothing here reads a clock.

import { isStudioCancelledStep, isStudioInterruptedStep, type StudioGraphDocument, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import { actorWords } from "../interrupts/decision-words.js";
import { graphStepValues, hasGraphSteps } from "../run/graph-steps.js";
import type { LiveExecution } from "../run/run-model.js";
import { isApprovalRejection, rejectedGate, type NodeStatus, type RunPhase } from "../run/status.js";
import { stepTotals, type TurnTotals } from "../run/run-totals.js";
import { answerShape } from "../render/answer-shape.js";
import { humanize } from "./agent-name.js";
import { owner, waitingWords } from "../run/reader-words.js";

export type StepRowStatus = NodeStatus | "reused";

export interface StepRow {
  readonly key: string;
  readonly kind: "step" | "wait";
  readonly nodeId: string;
  /** 1 for the node's first execution in this turn. */
  readonly occurrence: number;
  readonly status: StepRowStatus;
  readonly title: string;
  readonly nodeKind: string;
  /** An approval step that failed because a person rejected it: its row reads "Rejected", not "Failed". */
  readonly rejected?: true;
  /** A reused step a fork's edit set (lineage editedNodeIds): its row reads "Edited", as the map's ◆ Edited does. */
  readonly edited?: true;
  /** The step's own time (a person's time not in it); undefined when not known. */
  readonly durationMs: number | undefined;
  /**
   * A wait row: the decision in words ("Approved by you"), the tool it was about, and when it was decided. On a step
   * row: the questions a Stop withdrew while that step waited for them (always `withdrawn`; `about` names their tools,
   * `at` is when the Stop withdrew them), said in the row's meta.
   */
  readonly decision?: {
    readonly word: string; readonly about: string | null; readonly at: string | null; readonly interruptId: string;
    /** What was decided (absent while it waits, and for one withdrawn). */
    readonly kind?: "approve" | "reject" | "answer" | "continue" | "respond";
    /** Asked, then withdrawn with no decision (the turn stopped under it); `at` is when. */
    readonly withdrawn?: true;
    /** A pause point the turn stopped at (decided or withdrawn): its row reads "Paused". */
    readonly pause?: true;
  };
  /**
   * A step row that carries the questions a Stop withdrew (`decision`): the time a person was asked them (once, where
   * two were asked at once, as the turn's figure counts it), which no wait row says, so the rows still add up to the
   * turn's "waiting for you". Never part of `durationMs`.
   */
  readonly waitedMs?: number | undefined;
  /** A failed step's error, as recorded. */
  readonly error?: string | undefined;
  /**
   * The turn's input or answer step (listedRows): not a row of stepRows (the turn shows what went in and came out),
   * but the steps group lists it, so the group says as many steps as it lists and as the map counts.
   */
  readonly end?: true;
}

/** "lookup_order" → "Lookup order", "sync-crm" → "Sync crm" (agent-name.ts, which names an agent by its id the same way). */
export { humanize };

/**
 * A node's name in words: its label, else its id humanized. A step of an embedded workflow or map the map does not show
 * (a run paused there while the map is collapsed) is named by its parent and its own name: "Route › finish".
 */
export function nodeTitle(graph: StudioGraphDocument | undefined, nodeId: string): string {
  const node = graph?.nodes.find((item) => item.id === nodeId);
  if (node !== undefined || graph === undefined) return node?.label ?? humanize(nodeId);
  const declared: unknown = Object.hasOwn(graph, "breakpointDeclaration") ? (graph as { breakpointDeclaration?: unknown }).breakpointDeclaration : undefined;
  const nodes = declared !== null && typeof declared === "object" && Object.hasOwn(declared, "nodes")
    ? (declared as Pick<StudioGraphDocument, "nodes">).nodes : undefined;
  const child = Array.isArray(nodes) ? nodes.find((item) => item.id === nodeId) : undefined;
  const parentId = child !== undefined && Object.hasOwn(child, "parentId") ? child.parentId : null;
  if (child === undefined || parentId === null || !graph.nodes.some((item) => item.id === parentId)) return humanize(nodeId);
  const own = Object.hasOwn(child, "label") && child.label !== null && child.label.trim() !== "" ? child.label
    : humanize(Object.hasOwn(child, "localId") ? child.localId : nodeId);
  return `${nodeTitle(graph, parentId)} › ${own}`;
}

/** A decision in words, before who made it ("Declined with an instruction"), as Chat's decided card says it (DecisionCard.tsx). */
export const DECISION_WORD = {
  approve: "Approved", reject: "Rejected", answer: "Answered", continue: "Continued", respond: "Declined with an instruction"
} as const;

/**
 * A decision and who made it, from its record's actor, in the words Chat's decided card uses: "Approved by you",
 * "Declined with an instruction by the access token". The wait row and Timing (calls/trace-rows.ts) say the same; with
 * no actor known, the decision alone ("Approved"), not a guessed "you".
 */
export function decisionWords(decision: keyof typeof DECISION_WORD, actor?: string | undefined): string {
  const word = DECISION_WORD[decision];
  return actor === undefined ? word : `${word} by ${actorWords(actor)}`;
}

/** Withdrawn: asked, then the turn stopped (or went on) with no decision; its wait still counts as time a person was asked. */
const isWithdrawn = (item: StudioInterrupt) => item.resolution === null && item.status === "withdrawn";

/** A wait that is over: decided, or withdrawn. The turn's "waiting for you" counts every one, so each is a row. */
const isOver = (item: StudioInterrupt) => item.resolution !== null || isWithdrawn(item);

/**
 * What an interrupt reads as on its wait row: pending "Waiting for you", decided "Approved by you", withdrawn
 * "Withdrawn" (the turn stopped under it), and a pause point the turn stopped at "Paused", however it went on.
 */
function waitRow(item: StudioInterrupt, occurrence: number, durationMs: number | undefined, rejected?: string): StepRow {
  const about = item.tool?.toolName ?? (item.kind === "tool" ? item.label : null);
  const resolution = item.resolution;
  const withdrawn = isWithdrawn(item);
  const pause = item.kind === "breakpoint";
  const word = pause ? "Paused" : withdrawn ? (rejected === undefined ? "Withdrawn" : `Withdrawn: cancelled when ${owner()} rejected ${rejected}`) : resolution === null ? waitingWords()
    : decisionWords(resolution.decision, resolution.actor);
  return {
    key: `wait:${item.id}`, kind: "wait", nodeId: item.nodeId, occurrence, status: isOver(item) ? "done" : "waiting", title: word,
    nodeKind: "wait", durationMs,
    decision: {
      word, about, at: resolution?.resolvedAt ?? (withdrawn ? item.updatedAt : null), interruptId: item.id,
      ...(resolution === null ? {} : { kind: resolution.decision }), ...(withdrawn ? { withdrawn: true } : {}), ...(pause ? { pause: true } : {})
    }
  };
}

/**
 * How long a person was asked: the record's own times, from when it asked to its decision or to when it was withdrawn
 * (the server's run totals count the same span as time waiting for you).
 */
function decisionMs(item: StudioInterrupt): number | undefined {
  const end = item.resolution?.resolvedAt ?? (isWithdrawn(item) ? item.updatedAt : undefined);
  if (end === undefined) return undefined;
  const ms = Date.parse(end) - Date.parse(item.createdAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/**
 * How long before the end the view says a stopped turn ended a question may have been withdrawn and still be the Stop's
 * (Studio withdraws what a run left waiting when it next reads the run, so normally at or after that end).
 */
const STOP_SLACK_MS = 1_000;

/**
 * From when a question withdrawn under an attempt only the stream told of (no record of it yet) is the Stop's: once the
 * view says the turn was cancelled, from a little before the end it says; while the page holds a view read as that
 * attempt ran or waited (it knows of the Stop first, from the stream), from when that view was written, for the Stop
 * came after it and a question an earlier stop withdrew came before. NaN when not known (no view, or one read at a
 * stop before it: a save's question may be withdrawn after that view was written).
 */
function stopSince(view: StudioRunView | undefined): number {
  if (view === undefined) return Number.NaN;
  if (view.status === "cancelled") return Date.parse(view.endedAt ?? view.updatedAt) - STOP_SLACK_MS;
  return view.status === "running" || view.status === "waiting" ? Date.parse(view.updatedAt) : Number.NaN;
}

/**
 * The questions a Stop withdrew while `waits`' step waited for them: each of the step's waits withdrawn with no decision
 * that is not a pause point (that row reads "Paused"), during the attempt the row shows: withdrawn at or after
 * `startedAt`, its record's start; for an attempt only the stream told of (no record yet), at or after `since`
 * (stopSince), else not known yet. A question withdrawn earlier and then asked again, or withdrawn by an earlier stop
 * before Continue ran the step again, is history: a row of its own.
 */
function stoppedUnder(waits: readonly StudioInterrupt[], startedAt: string | undefined, since: number): StudioInterrupt[] {
  const began = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  const during = (item: StudioInterrupt) => {
    const at = Date.parse(item.updatedAt);
    if (startedAt !== undefined) return !(Number.isFinite(began) && at < began);
    return Number.isFinite(since) && at >= since;
  };
  return waits.filter((item) => isWithdrawn(item) && item.kind !== "breakpoint" && during(item));
}

/**
 * The tools questions were about, each named once in the order first asked, with how many when one was asked more than
 * once ("write_file ×2, delete_file"), or null when none was a tool's.
 */
function toolNames(items: readonly StudioInterrupt[]): string | null {
  const counts = new Map<string, number>();
  for (const item of items) {
    const tool = item.kind === "tool" ? item.tool?.toolName ?? item.label : null;
    if (tool !== null && tool !== "") counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  return counts.size === 0 ? null : [...counts].map(([tool, count]) => (count > 1 ? `${tool} ×${count}` : tool)).join(", ");
}

/**
 * What a step's row says of the questions a Stop withdrew: "withdrawn when you stopped" ("write_file withdrawn …" for a
 * tool's, "write_file, delete_file withdrawn …" for two, "write_file ×2 withdrawn …" for two calls of one tool).
 */
function stoppedWords(items: readonly StudioInterrupt[]): string {
  const tools = toolNames(items);
  const words = `withdrawn when ${owner()} stopped`;
  return tools === null ? words : `${tools} ${words}`;
}

/**
 * The person's time of questions asked together, from each one's asking to when it was withdrawn, counted once where
 * they overlap (the turn's "waiting for you" is the union of its waits); undefined when no span is known.
 */
function unionMs(items: readonly StudioInterrupt[]): number | undefined {
  const spans = items.flatMap((item) => {
    const from = Date.parse(item.createdAt);
    const ms = decisionMs(item);
    return ms === undefined || !Number.isFinite(from) ? [] : [[from, from + ms] as const];
  }).sort((a, b) => a[0] - b[0]);
  if (spans.length === 0) return undefined;
  let total = 0;
  let [start, end] = spans[0]!;
  for (const [from, to] of spans.slice(1)) {
    if (from > end) { total += end - start; [start, end] = [from, to]; } else end = Math.max(end, to);
  }
  return total + (end - start);
}

/** A pause point that stopped the turn after a step (none before it): its row comes after that step's, not before. */
const pausedAfter = (item: StudioInterrupt) => item.kind === "breakpoint" && item.breakpoint !== null && item.breakpoint.before.length === 0;

export interface StepRowsInput {
  readonly view: StudioRunView | undefined;
  /** The run's status as the page knows it (the live model's, which can be ahead of the view); the view's when absent. */
  readonly status?: RunPhase | undefined;
  readonly graph: StudioGraphDocument | undefined;
  readonly totals: TurnTotals | undefined;
  /** The run's decisions (pending and decided), each about a node of this run. */
  readonly decisions: readonly StudioInterrupt[];
  /** Live statuses from the run's stream: a node running now that the view has no record of yet. */
  readonly live?: Readonly<Record<string, NodeStatus>> | undefined;
  /** The executions the run's stream told of, in the order they started (a followed run's). */
  readonly executions?: readonly LiveExecution[] | undefined;
}

const NOT_STEPS: ReadonlySet<string> = new Set(["input", "output"]);

/** One execution in the order the story shows it: the view's record of it, else what the stream says of it. */
interface Ran {
  readonly nodeId: string;
  /** 1 for the node's first execution in this turn (every record counts, a resumed wait's included, as the shown totals count). */
  readonly occurrence: number;
  readonly kind: string;
  readonly superstep: number | undefined;
  /** The view's record status ("succeeded", "failed", "waiting", "skipped"), or the stream's node status. */
  readonly recorded: string | undefined;
  readonly live: NodeStatus | undefined;
  readonly error: string | undefined;
  /** Its record's metadata says a person's reject of its approval stopped it. */
  readonly rejected?: boolean;
  /** When the view's record says it started; undefined for one only the stream told of. */
  readonly startedAt: string | undefined;
}

/**
 * The executions the story shows, in order: the view's records, then the stream's executions the view has no record of
 * yet and that ran in or after its newest superstep. A waiting record followed by another execution of the same node
 * (the one that resumed it) is left out, and so is an execution the stream never saw end once its node ran again (that
 * one is not counted either).
 */
function executionsShown(view: StudioRunView | undefined, graph: StudioGraphDocument | undefined, executions: readonly LiveExecution[]): Ran[] {
  const steps = view?.steps ?? [];
  const all: Omit<Ran, "occurrence">[] = steps.map((step) => ({
    nodeId: step.nodeId, kind: step.kind, superstep: step.superstep, recorded: step.status, live: undefined, error: step.error, startedAt: step.startedAt,
    rejected: step.status === "failed" && isApprovalRejection(step.metadata)
  }));
  const recorded = new Set(steps.map((step) => `${step.nodeId}@${step.superstep}`));
  const newest = Math.max(-1, ...steps.map((step) => step.superstep));
  for (const item of executions) {
    const node = graph?.nodes.find((candidate) => candidate.id === item.nodeId);
    if (node === undefined || recorded.has(`${item.nodeId}@${item.superstep}`)) continue;
    // A stream execution with no superstep is new only while the view has no record of its node. One in the view's newest
    // superstep is new too (a sibling still running, or finished but not yet recorded, beside one the view holds).
    const after = item.superstep === undefined ? !steps.some((step) => step.nodeId === item.nodeId) : item.superstep >= newest;
    if (after) all.push({ nodeId: item.nodeId, kind: node.kind, superstep: item.superstep, recorded: undefined, live: item.status, error: undefined, startedAt: undefined });
  }
  const ranAgain = <T extends { readonly nodeId: string }>(list: readonly T[], index: number) => list.slice(index + 1).some((later) => later.nodeId === list[index]!.nodeId);
  // An execution the stream never saw end, once its node ran again (an attempt a dead worker or a stop cut short; a
  // Continue ran the node again), is neither shown nor counted: the run's record keeps no such attempt and nor do the
  // totals the rows read (run-totals.ts shownSteps), so counting it would read the next one against another's time.
  const cut = (item: Omit<Ran, "occurrence">) => item.recorded === undefined && (item.live === "running" || item.live === "interrupted" || item.live === "paused");
  const kept = all.filter((item, index) => !cut(item) || !ranAgain(all, index));
  const counts = new Map<string, number>();
  const numbered: Ran[] = kept.map((item) => {
    const occurrence = (counts.get(item.nodeId) ?? 0) + 1;
    counts.set(item.nodeId, occurrence);
    return { ...item, occurrence };
  });
  // A waiting record (or execution) is counted, as the record and the totals count it, and left out once the same node
  // ran again: the run that resumed it is the step.
  const waited = (item: Ran) => (item.recorded === undefined ? item.live === "waiting" : item.recorded === "waiting");
  return numbered.filter((item, index) => !waited(item) || !ranAgain(numbered, index));
}

/**
 * A recorded step's status in the story: the step a cancel aborted (its record carries the cancel's error) is Cancelled,
 * and the step a worker's exit stopped (omega dev stopped; its record carries the exit's error) is Interrupted, never
 * Failed, also once Continue ran it again; one that failed for its own reason is Failed, in a cancelled turn too. A step whose record still
 * says it waits for a person, in a turn that has ended, waits for no one: it stopped when the turn did (Cancelled when
 * the turn was cancelled or failed around it, Interrupted when omega dev stopped), never "Waiting for you".
 */
export function recordedStatus(status: string, error: unknown, phase?: RunPhase | undefined): NodeStatus {
  if (status === "succeeded") return "done";
  if (status === "failed") return isStudioCancelledStep({ status, error }) ? "cancelled" : isStudioInterruptedStep({ status, error }) ? "interrupted" : "failed";
  if (phase === "cancelled" || phase === "failed") return "cancelled";
  if (phase === "interrupted") return "interrupted";
  return "waiting";
}

/**
 * A step the stream told of: the aborted one already arrives Cancelled (its frame carries the cancel's error, run-model.ts),
 * one still running when the turn was cancelled stopped with it, and one that waited, in an ended turn, as recorded.
 */
function liveStatus(status: NodeStatus, cancelled: boolean, phase: RunPhase | undefined): NodeStatus {
  if (status === "waiting") return recordedStatus("waiting", undefined, phase);
  return cancelled && status === "running" ? "cancelled" : status;
}

/** The turn has ended: nothing in it waits for anyone. */
const endedPhase = (phase: RunPhase | undefined) => phase === "succeeded" || phase === "failed" || phase === "cancelled" || phase === "interrupted";

export function stepRows({ view, status, graph, totals, decisions, live, executions }: StepRowsInput): StepRow[] {
  const rows: StepRow[] = [];
  // A rejection ends the run, so the other questions still open are cancelled with it: their rows say which one.
  const rejectedItem = decisions.find((item) => item.resolution?.decision === "reject" && item.kind !== "breakpoint");
  const rejectedName = rejectedItem === undefined ? undefined : rejectedItem.tool?.toolName ?? rejectedItem.label ?? nodeTitle(graph, rejectedItem.nodeId);
  const cancelled = (status ?? view?.status) === "cancelled";
  const inherited = new Set(view?.lineage?.relation === "copy" ? [] : view?.lineage?.inheritedNodeIds ?? []);
  const editedIds = new Set(view?.lineage?.relation === "copy" ? [] : view?.lineage?.editedNodeIds ?? []);
  const editedMark = (nodeId: string, status: StepRowStatus) => (status === "reused" && editedIds.has(nodeId) ? { edited: true as const } : {});
  const seen = new Map<string, number>();
  const usedWaits = new Set<string>();
  // The waits over for a step: its decided and withdrawn questions, and a pause point before it; then those over before
  // a run of it that no row says yet.
  const overOf = (nodeId: string) => decisions
    .filter((item) => item.nodeId === nodeId && isOver(item) && !pausedAfter(item))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const waitsOf = (nodeId: string) => overOf(nodeId).filter((item) => !usedWaits.has(item.id));
  const phase = status ?? view?.status;
  const asksNow = (nodeId: string) => decisions.some((item) => item.nodeId === nodeId && item.kind !== "breakpoint" && item.status === "pending" && item.resolution === null);
  // Each run of a step the story shows, as its row says it.
  const shownRuns = executionsShown(view, graph, executions ?? []).flatMap((ran) => {
    seen.set(ran.nodeId, Math.max(seen.get(ran.nodeId) ?? 0, ran.occurrence));
    if (NOT_STEPS.has(ran.kind) || ran.recorded === "skipped") return [];
    const reused = ran.recorded !== undefined && inherited.has(ran.nodeId) && ran.occurrence === 1;
    const waiting = ran.recorded === undefined ? ran.live === "waiting" : ran.recorded === "waiting";
    const resuming = waiting && (phase === "running" || phase === "starting") && !asksNow(ran.nodeId);
    const shown: StepRowStatus = reused ? "reused" : resuming ? "running"
      : ran.recorded === undefined ? liveStatus(ran.live!, cancelled, phase) : recordedStatus(ran.recorded, ran.error, phase);
    return [{ ran, reused, shown }];
  });
  // The questions a Stop withdrew while a step waited belong to the run it stopped: the step's latest (a loop's second
  // pass, never its first). That run's row says them and their time; no row of their own, and none before an earlier run.
  const stoppedOf = new Map<Ran, StudioInterrupt[]>();
  if (cancelled) {
    const latest = new Map(shownRuns.map((item) => [item.ran.nodeId, item] as const));
    const since = stopSince(view);
    for (const { ran, shown } of latest.values()) {
      const stopped = shown === "cancelled" ? stoppedUnder(overOf(ran.nodeId), ran.startedAt, since) : [];
      if (stopped.length === 0) continue;
      stoppedOf.set(ran, stopped);
      for (const item of stopped) usedWaits.add(item.id);
    }
  }
  // A step the fork took from its parent that its own record does not hold is still a step of the turn: a row says it was
  // reused, in the graph's order, before the steps this run took (so the count is what a person counts on the map).
  const recordedIds = new Set(view?.steps.map((item) => item.nodeId));
  for (const node of graph?.nodes ?? []) {
    if (!inherited.has(node.id) || recordedIds.has(node.id) || NOT_STEPS.has(node.kind)) continue;
    rows.push({ key: `step:${node.id}:1`, kind: "step", nodeId: node.id, occurrence: 1, nodeKind: node.kind, status: "reused", title: nodeTitle(graph, node.id), durationMs: undefined, ...editedMark(node.id, "reused") });
  }
  for (const { ran, reused, shown } of shownRuns) {
    const { occurrence } = ran;
    const own = reused ? undefined : stepTotals(totals, ran.nodeId, occurrence);
    // Waits over for this node, before it: also while its record still says it waits (the run is resuming it).
    // Several runs of a node of LangGraph's can go on at once: a question is not that of one that ended without an answer.
    const others = hasGraphSteps(view) && ran.recorded === "succeeded" && shownRuns.slice(shownRuns.findIndex((item) => item.ran === ran) + 1).some((item) => item.ran.nodeId === ran.nodeId);
    const waits = reused ? [] : waitsOf(ran.nodeId).filter((item) => !others || Date.parse(ran.startedAt ?? "") >= Date.parse(item.createdAt));
    const stopped = stoppedOf.get(ran) ?? [];
    // The run's only question takes the server's figure for the person's time in the run; else each its own times.
    const only = waits.length + stopped.length === 1 && own !== undefined && own.humanWaitMs > 0 ? own.humanWaitMs : undefined;
    for (const item of waits) {
      usedWaits.add(item.id);
      rows.push(waitRow(item, occurrence, only ?? decisionMs(item), rejectedName));
    }
    // A step cut short (Interrupted) never recorded an end: how long it ran is not known (the server's figure stops at its
    // last event, often its start), so its row shows no time, never "0.0 s".
    rows.push({
      key: `step:${ran.nodeId}:${occurrence}`, kind: "step", nodeId: ran.nodeId, occurrence, nodeKind: ran.kind, status: shown,
      title: nodeTitle(graph, ran.nodeId), durationMs: shown === "interrupted" ? undefined : own?.agentMs ?? undefined, ...editedMark(ran.nodeId, shown),
      ...(ran.error === undefined || shown !== "failed" ? {} : { error: ran.error }),
      ...(ran.rejected === true && shown === "failed" ? { rejected: true as const } : {}),
      ...(stopped.length === 0 ? {} : {
        decision: { ...waitRow(stopped.at(-1)!, occurrence, undefined).decision!, word: stoppedWords(stopped), about: toolNames(stopped) },
        // The server's figure when they are all the person's time in this run, else their own times, counted once where they overlap.
        waitedMs: waits.length === 0 && own !== undefined && own.humanWaitMs > 0 ? own.humanWaitMs : unionMs(stopped)
      })
    });
  }
  // Nodes under way by the page's statuses that no row shows yet (a run read before its stream replayed; a tool call that
  // waits; a paused or interrupted run's next step), then what waits for a person. Never for a node the stream's
  // executions already place, never a second row for a node already under way, and a node waits, pauses or is
  // interrupted only where it has no record yet (one with a record is where the record says). A run whose record says it
  // ended has nothing under way, whatever a lagging store says.
  const ended = view?.status === "succeeded" || view?.status === "failed" || view?.status === "cancelled";
  const streamed = new Set((executions ?? []).map((item) => item.nodeId));
  for (const [nodeId, status] of Object.entries(ended ? {} : live ?? {})) {
    if (status !== "running" && status !== "waiting" && status !== "paused" && status !== "interrupted") continue;
    const node = graph?.nodes.find((item) => item.id === nodeId);
    if (node === undefined || NOT_STEPS.has(node.kind) || streamed.has(nodeId)) continue;
    const own = rows.filter((row) => row.kind === "step" && row.nodeId === nodeId);
    if (own.some((row) => row.status !== "done" && row.status !== "reused") || (status !== "running" && own.length > 0)) continue;
    const occurrence = (seen.get(nodeId) ?? 0) + 1;
    const row: StepRow = { key: `step:${nodeId}:${occurrence}`, kind: "step", nodeId, occurrence, nodeKind: node.kind, status, title: nodeTitle(graph, nodeId), durationMs: undefined };
    // A step this run is running now is not reused, whatever the lineage says of it: its row is the running one, in the place the reused one held.
    const reusedAt = status === "running" ? rows.findIndex((item) => item.kind === "step" && item.nodeId === nodeId && item.status === "reused") : -1;
    if (reusedAt >= 0) rows[reusedAt] = row; else rows.push(row);
  }
  const waitingStep = (nodeId: string) => rows.some((row) => row.kind === "step" && row.nodeId === nodeId && row.status === "waiting");
  for (const item of decisions) {
    if (usedWaits.has(item.id)) continue;
    if (isOver(item)) {
      // Before the step that asked when it has a row (one shown from the page's statuses), after the step a pause point
      // stopped the turn after, else where it happened: last.
      const own = rows.map((row) => row.kind === "step" && row.nodeId === item.nodeId && row.status !== "reused");
      const step = pausedAfter(item) ? own.lastIndexOf(true) : own.indexOf(true);
      const at = step < 0 ? rows.length : pausedAfter(item) ? step + 1 : step;
      rows.splice(at, 0, waitRow(item, seen.get(item.nodeId) ?? 1, decisionMs(item), rejectedName));
      continue;
    }
    if (item.kind === "breakpoint") continue;
    // A question still open in a turn that has ended asks no one (its card says there is nothing to decide).
    if (item.status !== "pending" || waitingStep(item.nodeId) || endedPhase(phase)) continue;
    // No step row says who asks: the wait row names the step.
    const row = waitRow(item, seen.get(item.nodeId) ?? 1, undefined);
    rows.push(row.decision?.about === null ? { ...row, decision: { ...row.decision, about: nodeTitle(graph, item.nodeId) } } : row);
  }
  // The approval step a person rejected failed the run on purpose: its row says what happened.
  const gate = rejectedGate(view);
  if (gate !== undefined) {
    let at = -1;
    rows.forEach((row, index) => { if (row.kind === "step" && row.nodeId === gate.nodeId && row.status === "failed") at = index; });
    if (at >= 0) rows[at] = { ...rows[at]!, rejected: true };
  }
  return rows;
}

/** A turn's rows from what the story knows of its run: its view, status, totals and decisions, and its stream when followed. */
export function turnRows(record: {
  readonly view: StudioRunView | undefined; readonly status: RunPhase; readonly totals: TurnTotals | undefined;
  readonly decisions: readonly StudioInterrupt[];
  readonly live: { readonly nodes: Readonly<Record<string, NodeStatus>>; readonly executions?: readonly LiveExecution[] | undefined } | undefined;
}, graph: StudioGraphDocument | undefined): StepRow[] {
  return stepRows({
    view: record.view, status: record.status, graph, totals: record.totals, decisions: record.decisions,
    live: record.live?.nodes, executions: record.live?.executions
  });
}

/** An input or answer step that ran. The start and the end of a graph that another framework ran are places, not steps. */
const isEnd = (step: StudioRunView["steps"][number]) => NOT_STEPS.has(step.kind) && step.status === "succeeded" && graphStepValues(step) === undefined;

/**
 * The turn's input and answer steps that ran (kept out of the rows, as the turn shows them): with the rows' steps they
 * make the count the map shows ("step 3 of 3"), so a turn's line counts them too.
 */
export function endSteps(view: StudioRunView | undefined): number {
  return view?.steps.filter(isEnd).length ?? 0;
}

/** The steps a turn ran (wait rows are not steps). */
export function stepCount(rows: readonly StepRow[]): number {
  return rows.filter((row) => row.kind === "step").length;
}

/**
 * The steps a turn that has not ended ran so far: its steps, less the one a pause point stopped it before (Paused: it has
 * not run). Paused before Support, with Input done, that is 1 step, not 2.
 */
export function stepsSoFar(rows: readonly StepRow[]): number {
  return rows.filter((row) => row.kind === "step" && row.status !== "paused").length;
}

/**
 * What a turn's steps group lists: its rows, with the input steps that ran before them and the answer steps after them
 * (the steps endSteps counts), so a group that says "3 steps" opens to those 3 steps. Each takes its name from the map
 * and its time from the totals.
 */
export function listedRows(rows: readonly StepRow[], view: StudioRunView | undefined, graph: StudioGraphDocument | undefined, totals: TurnTotals | undefined): StepRow[] {
  const seen = new Map<string, number>();
  const ends = (view?.steps ?? []).filter(isEnd).map((step): StepRow => {
    const occurrence = (seen.get(step.nodeId) ?? 0) + 1;
    seen.set(step.nodeId, occurrence);
    return {
      key: `end:${step.nodeId}:${occurrence}`, kind: "step", nodeId: step.nodeId, occurrence, nodeKind: step.kind, status: "done",
      title: nodeTitle(graph, step.nodeId), durationMs: stepTotals(totals, step.nodeId, occurrence)?.agentMs ?? undefined, end: true
    };
  });
  return [...ends.filter((row) => row.nodeKind === "input"), ...rows, ...ends.filter((row) => row.nodeKind !== "input")];
}

/** Fields whose value says why a step chose what it did. */
const REASON_KEYS: ReadonlySet<string> = new Set(["reason", "why", "rationale"]);

/** Whether the step a row stands for answered with a reason (`{ route, reason }`), read from the turn's record. */
function givesReason(view: StudioRunView, row: StepRow): boolean {
  const records = view.steps.filter((step) => step.nodeId === row.nodeId && step.status === "succeeded");
  const shape = answerShape((records[row.occurrence - 1] ?? records.at(-1))?.output);
  const fields = shape.kind === "fields" || shape.kind === "text" ? shape.fields : [];
  return fields.some((field) => REASON_KEYS.has(field.key.toLowerCase()));
}

/**
 * The agent step "Why?" (and `w`) opens: the latest one whose answer gives a reason (a `reason`, `why` or `rationale`
 * field, as Support's Draft reply does), else the latest one that answered, failed, or was reused from the version it
 * came from; never a step a cancel aborted (it made no finished call) or one still running or waiting.
 */
export function whyStep(rows: readonly StepRow[], view?: StudioRunView): string | undefined {
  const agents = [...rows].reverse()
    .filter((row) => row.kind === "step" && row.nodeKind === "agent" && (row.status === "done" || row.status === "failed" || row.status === "reused"));
  const reasoned = view === undefined ? undefined : agents.find((row) => givesReason(view, row));
  return (reasoned ?? agents[0])?.nodeId;
}

/** The steps that finished (Done, or Reused from the version it came from): what a cancelled turn kept. */
export function finishedCount(rows: readonly StepRow[]): number {
  return rows.filter((row) => row.kind === "step" && (row.status === "done" || row.status === "reused")).length;
}

/**
 * Each step row's share of the turn's longest step (0..1), for the 2 px bar under it (§6.4: the slow step shows at a
 * glance). A wait row has no bar and sets no scale: a person's time is never drawn against the agent's.
 */
export function barShares(rows: readonly StepRow[]): ReadonlyMap<string, number> {
  const steps = rows.filter((row) => row.kind === "step");
  const longest = Math.max(0, ...steps.map((row) => row.durationMs ?? 0));
  return new Map(rows.map((row) => [row.key, row.kind !== "step" || longest === 0 || row.durationMs === undefined ? 0 : row.durationMs / longest]));
}
