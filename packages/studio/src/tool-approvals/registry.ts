// Tool calls waiting for a person, on the server: one concern. When an attempt asks about a tool call
// (attempt-scope.ts), the call becomes an interrupt row of kind `tool` (its arguments are the row's input), so it
// counts as waiting, shows in the waiting list and the DECISION panel, and is decided exactly once through
// `POST /studio/v1/interrupts/{id}/resolve` like every other pause. The waiter lives only as long as the
// attempt: when the attempt ends (it finished, or the worker went away and the run is interrupted) its rows that
// were never decided are withdrawn, and a Continue that runs the step again asks again under a new row.
// A test's run (an experiment row, tagged by the server) asks nobody: in tests every tool call that asks first is
// approved (STUDIO-10X §6.15, "a test of the Support sample never stops at an approval"), as the Tests sheet says, and
// the call's own record says the tests approved it. Only the experiment runner tags a run: a fork or replay of a test's
// run is a person's run (fork/fork-plan.ts drops the tag), so it asks.

import { createHash } from "node:crypto";
import { canonicalJson, type JsonObject } from "@omega/core";
import { STUDIO_TESTS_REVIEWER_ID, StudioProtocolError, studioExperimentTagOf } from "@omega/studio-protocol";
import { runRow, type StudioRunRow } from "../runs/run-row.js";
import type { StudioInterruptChange, StudioInterruptProjection, StudioInterruptRow } from "../interrupts/interrupt-store.js";
import type { StudioInterrupts } from "../interrupts/interrupts.js";
import { studioRunOwnerAlive, studioRunOwnerLease } from "../runs/interrupted-recovery.js";
import type { PostgresStudioInterruptStore } from "../runs/postgres-interrupts.js";
import type { StudioRunIndexStore } from "../runs/run-store.js";
import type { StudioToolAnswer, StudioToolAsk } from "./attempt-scope.js";

/** The run and attempt a tool call belongs to. */
export interface StudioToolAskSource {
  readonly runId: string;
  readonly workflowId: string;
  /** The attempt executing the run; its end withdraws what it left undecided. */
  readonly attempt: string;
  /** The attempt's abort signal: a call whose attempt was aborted while it was being asked is not recorded. */
  readonly signal?: AbortSignal;
}

/** A call being asked: its run is still being read, so it has no row or waiter yet. */
interface Asking {
  readonly attempt: string;
  ended: boolean;
}

/** How often a server whose attempts wait on tool calls looks for decisions another server made on them (a run store URL). */
export const TOOL_DELIVERY_POLL_MS = 250;

function stoppedWhileWaiting(): StudioProtocolError {
  return new StudioProtocolError("invalid_run", "The run stopped while this tool call waited for a decision", 409);
}

interface Waiter {
  readonly attempt: string;
  readonly runId: string;
  readonly resolve: (answer: StudioToolAnswer) => void;
  readonly reject: (error: Error) => void;
}

export class StudioToolApprovals {
  private readonly waiters = new Map<string, Waiter>();
  private readonly asking = new Set<Asking>();
  /** On a run store URL: the timer that reads the decisions other servers handed to this server's waiting calls. */
  private deliveries: ReturnType<typeof setInterval> | undefined;
  private delivering: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly interrupts: StudioInterrupts, private readonly index: StudioRunIndexStore, private readonly clock: () => Date) {}

  /**
   * Withdraws every tool call nobody waits on any more: no attempt here waits on it, and its run does not execute in a
   * live process that shares this store (its owner is gone: the run is, or is about to be, interrupted). On opening the
   * store that is what a stopped omega dev left; afterwards it is what a peer omega dev on the same store left when it
   * was killed, so a run shown Interrupted never keeps a decision that can no longer reach its call.
   */
  async withdrawOrphans(): Promise<void> {
    if (this.interrupts.external !== undefined) return this.withdrawOrphansShared(this.interrupts.external);
    const at = this.now();
    const changes: Array<StudioInterruptChange | undefined> = [];
    for (const row of this.interrupts.store.list(["pending"])) {
      if (row.kind !== "tool" || this.waiters.has(row.id)) continue;
      const entry = await runRow(this.index, row.runId);
      // With lease liveness on, the owner's incarnation lease is read too, before the waiter check below.
      const asked = entry?.status === "running" ? studioRunOwnerLease(this.index, Object.hasOwn(entry, "owner") ? entry.owner : undefined) : undefined;
      const lease = asked === undefined ? undefined : await asked;
      if (this.waiters.has(row.id)) continue; // Asked again while the run was read: someone waits on it now.
      if (entry?.status === "running" && studioRunOwnerAlive(entry.owner, lease)) continue;
      changes.push(...this.withdrawRows(row.runId, [row.id], at));
    }
    if (changes.length > 0) this.interrupts.publish(changes);
  }

  /**
   * Records the call as waiting and resolves with the decision on it; a test's run is approved at once. The run is read
   * first; while that read is on its way the call already counts as waiting (`waitingFor`), and what is recorded after
   * it (the row and its waiter, or nothing when the attempt was aborted or ended meanwhile) is one synchronous step.
   * A closed registry refuses new calls.
   */
  async ask(source: StudioToolAskSource, ask: StudioToolAsk): Promise<StudioToolAnswer> {
    if (this.closed) throw stoppedWhileWaiting();
    if (this.interrupts.external !== undefined) return this.askShared(this.interrupts.external, source, ask);
    const asking: Asking = { attempt: source.attempt, ended: false };
    this.asking.add(asking);
    let entry: StudioRunRow | undefined;
    try { entry = await runRow(this.index, source.runId); } finally { this.asking.delete(asking); }
    if (studioExperimentTagOf(entry?.input.metadata) !== undefined) return TEST_APPROVAL;
    if (this.closed || asking.ended || source.signal?.aborted === true) throw stoppedWhileWaiting();
    const at = this.now();
    const { id, change } = this.interrupts.store.upsert(toolProjection(source, ask, entry?.lastCheckpointId ?? "", at), at);
    const answer = new Promise<StudioToolAnswer>((resolve, reject) => {
      this.waiters.set(id, { attempt: source.attempt, runId: source.runId, resolve, reject });
    });
    this.interrupts.publish([change]);
    return answer;
  }

  /** Whether a decision on this row can still reach the call (its attempt is still waiting on it). */
  waiting(interruptId: string): boolean { return this.waiters.has(interruptId); }

  /** Whether a tool call of this attempt waits for a decision right now. */
  waitingFor(attempt: string): boolean {
    for (const waiter of this.waiters.values()) if (waiter.attempt === attempt) return true;
    for (const asking of this.asking) if (asking.attempt === attempt && !asking.ended) return true;
    return false;
  }

  /** Hands the decision to the waiting call; false when nothing waits on the row any more. */
  answer(interruptId: string, answer: StudioToolAnswer): boolean {
    const waiter = this.waiters.get(interruptId);
    if (waiter === undefined) return false;
    this.waiters.delete(interruptId);
    this.stopWatchingIfIdle();
    waiter.resolve(answer);
    return true;
  }

  /** Withdraws a row whose call no longer waits (its attempt ended while a decision was on its way to it). */
  forget(runId: string, interruptId: string): void {
    if (this.interrupts.external !== undefined) { this.withdrawShared(this.interrupts.external, runId, [interruptId]); return; }
    this.interrupts.publish(this.withdrawRows(runId, [interruptId], this.now()));
  }

  /** The attempt ended: what it left undecided is withdrawn, and its waiters (if any still run) are told no. */
  ended(attempt: string): void {
    const at = this.now();
    const byRun = new Map<string, string[]>();
    for (const asking of this.asking) if (asking.attempt === attempt) asking.ended = true;
    for (const [id, waiter] of this.waiters) {
      if (waiter.attempt !== attempt) continue;
      this.waiters.delete(id);
      waiter.reject(stoppedWhileWaiting());
      byRun.set(waiter.runId, [...(byRun.get(waiter.runId) ?? []), id]);
    }
    this.stopWatchingIfIdle();
    const shared = this.interrupts.external;
    if (shared !== undefined) {
      for (const [runId, ids] of byRun) this.withdrawShared(shared, runId, ids);
      return;
    }
    const changes: Array<StudioInterruptChange | undefined> = [];
    for (const [runId, ids] of byRun) changes.push(...this.withdrawRows(runId, ids, at));
    this.interrupts.publish(changes);
  }

  /** Stops delivery polling and waits for any issued poll. The server ends the waiting attempts separately. */
  close(): Promise<void> {
    this.closed = true;
    this.stopWatching();
    return this.delivering ?? Promise.resolve();
  }

  // The shared rows (a run store URL). A call's row is written to Postgres, and the decision on it may come from any server:
  // it is claimed on the row together with the answer, and this server reads that answer from the row at a bounded interval.

  private async askShared(external: PostgresStudioInterruptStore, source: StudioToolAskSource, ask: StudioToolAsk): Promise<StudioToolAnswer> {
    const asking: Asking = { attempt: source.attempt, ended: false };
    this.asking.add(asking);
    const gone = () => this.closed || asking.ended || source.signal?.aborted === true;
    let id: string;
    try {
      const entry = await runRow(this.index, source.runId);
      if (studioExperimentTagOf(entry?.input.metadata) !== undefined) return TEST_APPROVAL;
      if (gone()) throw stoppedWhileWaiting();
      const at = this.now();
      ({ id } = await external.upsert(toolProjection(source, ask, entry?.lastCheckpointId ?? "", at), at));
      if (gone()) {
        // The attempt ended while its row was being written: nothing waits on the call, so its row is withdrawn at once.
        await external.withdrawOnly(source.runId, [id], this.now()).catch(() => undefined);
        throw stoppedWhileWaiting();
      }
      // From here to the waiter being recorded there is no await: the attempt's end finds either the flag above or the waiter.
      const answer = new Promise<StudioToolAnswer>((resolve, reject) => {
        this.waiters.set(id, { attempt: source.attempt, runId: source.runId, resolve, reject });
      });
      this.watchDeliveries(external);
      return await answer;
    } finally { this.asking.delete(asking); }
  }

  private watchDeliveries(external: PostgresStudioInterruptStore): void {
    if (this.deliveries !== undefined) return;
    this.deliveries = setInterval(() => {
      if (this.closed || this.delivering !== undefined) return;
      this.delivering = this.deliverShared(external).catch(() => undefined).finally(() => { this.delivering = undefined; });
    }, TOOL_DELIVERY_POLL_MS);
    this.deliveries.unref();
  }

  /** Hands each waiting call the answer a decision (on any server) left on its row. */
  private async deliverShared(external: PostgresStudioInterruptStore): Promise<void> {
    const ids = [...this.waiters.keys()];
    if (ids.length === 0) { this.stopWatching(); return; }
    for (const row of await external.deliveries(ids)) {
      if (row.delivery === undefined || (row.status !== "resolving" && row.status !== "resolved")) continue;
      this.answer(row.id, row.delivery.answer as StudioToolAnswer);
    }
  }

  private stopWatching(): void {
    if (this.deliveries !== undefined) clearInterval(this.deliveries);
    this.deliveries = undefined;
  }

  private stopWatchingIfIdle(): void {
    if (this.waiters.size === 0) this.stopWatching();
  }

  /** Withdraws exactly these rows of the run when they still wait. A failed write leaves them for the next orphan sweep. */
  private withdrawShared(external: PostgresStudioInterruptStore, runId: string, ids: readonly string[]): void {
    void external.withdrawOnly(runId, ids, this.now()).catch(() => undefined);
  }

  private async withdrawOrphansShared(external: PostgresStudioInterruptStore): Promise<void> {
    const at = this.now();
    for (const row of await external.list(["pending"])) {
      if (row.kind !== "tool" || this.waiters.has(row.id)) continue;
      const entry = await runRow(this.index, row.runId);
      const asked = entry?.status === "running" ? studioRunOwnerLease(this.index, Object.hasOwn(entry, "owner") ? entry.owner : undefined) : undefined;
      const lease = asked === undefined ? undefined : await asked;
      if (this.waiters.has(row.id)) continue;
      if (entry?.status === "running" && studioRunOwnerAlive(entry.owner, lease)) continue;
      await external.withdrawOnly(row.runId, [row.id], at);
    }
  }

  // Withdraws exactly these pending rows of the run (the store withdraws every pending row it is not told to keep).
  private withdrawRows(runId: string, ids: readonly string[], at: string): StudioInterruptChange[] {
    const keep = new Set(this.interrupts.store.forRun(runId).filter((row: StudioInterruptRow) => !ids.includes(row.id)).map((row) => row.id));
    return this.interrupts.store.withdraw(runId, keep, at);
  }

  private now(): string { return this.clock().toISOString(); }
}

/** What a tool call in a test's run is told: approved, by the tests; its `studio.tool.started` keeps who and why. */
export const TEST_APPROVAL: StudioToolAnswer = {
  approved: true, reason: "In tests, every tool call that asks first is approved.", reviewerId: STUDIO_TESTS_REVIEWER_ID
};

/** The arguments a decision runs the call with: an approval's edits when they change anything. */
export function editedArguments(row: Pick<StudioInterruptRow, "input">, edits: JsonObject | undefined): JsonObject | undefined {
  if (edits === undefined) return undefined;
  return JSON.stringify(sortKeys(edits)) === JSON.stringify(sortKeys(row.input)) ? undefined : edits;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
}

function toolProjection(source: StudioToolAskSource, ask: StudioToolAsk, checkpointId: string, at: string): StudioInterruptProjection {
  const input = JSON.parse(JSON.stringify(ask.arguments)) as JsonObject;
  const digest = createHash("sha256").update(canonicalJson([source.runId, source.attempt, ask.callId, ask.approvalId, input])).digest("hex");
  return {
    runId: source.runId, workflowId: source.workflowId, kind: "tool", nodeId: ask.nodeId ?? "", label: ask.toolName, key: ask.callId,
    checkpointId, reason: ask.reason, input, answerSchema: null, breakpoint: null,
    tool: { toolName: ask.toolName, callId: ask.callId, inputSchema: ask.inputSchema, tag: ask.tag, risk: ask.risk },
    toolReviewId: `tool-review-${digest}`, expiresAt: null, since: at, ...toolDecisionFields(ask)
  };
}

// Unlike the declared tool policy (attempt-scope.ts), the worker asks over JSON: only the ask's own fields count.
function toolDecisionFields(ask: StudioToolAsk): Pick<StudioInterruptProjection, "allowedDecisions" | "remoteMcp"> {
  const allowedDecisions = Object.hasOwn(ask, "allowedDecisions") ? allowedDecisionKinds(ask.allowedDecisions) : undefined;
  return {
    ...(allowedDecisions === undefined ? {} : { allowedDecisions }),
    ...(Object.hasOwn(ask, "remoteMcp") && ask.remoteMcp === true ? { remoteMcp: true } : {})
  };
}

import { allowedDecisionKinds } from "../interrupts/approval-rules.js";
