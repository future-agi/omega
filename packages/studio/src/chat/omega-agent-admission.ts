// Omega Agents sessions are append-only. Admission is a recorded start, not a queued request or
// the harness's compactable transcript. Reserve the session synchronously before asynchronous dispatch.
import { canonicalJson, type AgentWorkflow, type AgentWorkflowRunInput } from "@omega/core";
import { StudioProtocolError, studioChatTurnOf } from "@omega/studio-protocol";
import { runRow, sessionRuns, type StudioRunRow } from "../runs/run-row.js";
import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioRunEventStore, StudioRunIndexStore } from "../runs/run-store.js";
import { StudioChatTree } from "./transcript.js";
import { omegaAgentHistoryMismatch, omegaAgentLedgerRevision } from "./omega-agent-revision.js";

/** A queued request can fail/cancel before execution. Only an actually recorded start admits its input. */
export async function omegaAgentRunWasAdmitted(events: StudioRunEventStore, runId: string): Promise<boolean> {
  return (await events.list(runId)).some(({ event }) => event.kind === "workflow.started");
}

/** The adapter's execution envelope, also used by route admission and Chat projection. */
export function isOmegaAgentWorkflow(workflow: AgentWorkflow): boolean {
  const metadata = workflow.metadata;
  return metadata !== undefined && Object.hasOwn(metadata, "studioAdapter") && metadata.studioAdapter === "omega-agent";
}

/** One harness session's durable ledger, independent of which HTTP route originally linked its runs. */
export async function omegaAgentSessionRuns(
  index: StudioRunIndexStore, events: StudioRunEventStore, workflowId: string, sessionId: string
): Promise<StudioRunRow[]> {
  const rows: StudioRunRow[] = [];
  for (const { id, workflowId: runs, input } of await sessionRuns(index, { session: sessionId, runs: [] })) {
    if (runs !== workflowId || !Object.hasOwn(input, "sessionId") || Object.getOwnPropertyDescriptor(input, "sessionId")?.value !== sessionId || !await omegaAgentRunWasAdmitted(events, id)) continue;
    const row = await runRow(index, id);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

// Shared by every execution context/route using this store, including stateless raw runs. The durable
// ledger is the event log; these reservations cover the pre-event gap and live only for the attempt.
const reservations = new WeakMap<StudioRunIndexStore, Set<string>>();

/** Reserves the key before its first await, then checks the current tail. Release only after final persistence/failure. */
export async function reserveOmegaAgentAdmission(ctx: StudioExecutionContext, input: AgentWorkflowRunInput): Promise<(() => void) | undefined> {
  if (!isOmegaAgentWorkflow(ctx.fixture.workflow)) return;
  const sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
  // No explicit session means the adapter will allocate a unique session for this run.
  const key = sessionId === undefined ? undefined : JSON.stringify([ctx.fixture.workflow.id, sessionId]);
  const held = reservations.get(ctx.index) ?? new Set<string>();
  if (key !== undefined && held.has(key)) throw refuse();
  if (key === undefined) { await validateOmegaAgentAdmission(ctx, input); return; }
  // Held across the validation's awaits, so a concurrent caller cannot read the same tail (as the sync check could not).
  reservations.set(ctx.index, held);
  held.add(key);
  try { await validateOmegaAgentAdmission(ctx, input); } catch (error) { held.delete(key); throw error; }
  return () => { held.delete(key); };
}

/** Also checked on continuation: deletion revokes the session even if an external store kept the run. */
export function assertOmegaAgentSessionActive(ctx: StudioExecutionContext, input: AgentWorkflowRunInput): void {
  if (!isOmegaAgentWorkflow(ctx.fixture.workflow)) return;
  const sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
  if (sessionId !== undefined && ctx.sessionDeleted?.(ctx.fixture.workflow.id, sessionId)) {
    throw new StudioProtocolError("invalid_run", "This Omega Agents session was deleted and cannot be used again; start a new thread", 409);
  }
}

/** Read-only preflight before a multitask interrupt can cancel anything. Rechecked at actual dispatch. */
export async function validateOmegaAgentAdmission(ctx: StudioExecutionContext, input: AgentWorkflowRunInput): Promise<void> {
  if (!isOmegaAgentWorkflow(ctx.fixture.workflow)) return;
  assertOmegaAgentSessionActive(ctx, input);
  const sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
  const turn = studioChatTurnOf(input.input);
  const rows = sessionId === undefined ? [] : await omegaAgentSessionRuns(ctx.index, ctx.events, ctx.fixture.workflow.id, sessionId);
  const attempts = rows.flatMap((row) => {
    const prior = studioChatTurnOf(row.input.input);
    if (prior === undefined) return [];
    const step = row.steps.filter((item) => item.kind === "agent").at(-1);
    const output = step?.output;
    const content = typeof output === "object" && output !== null && !Array.isArray(output) && Object.hasOwn(output, "content") ? output.content : undefined;
    const text = typeof content === "string" ? content : content == null ? "" : JSON.stringify(content);
    return [{ runId: row.id, turn: prior, reply: { status: row.status, text, error: null, toolCalls: [] }, historyText: text }];
  });
  if (turn === undefined && attempts.length === 0) return;
  // A plain run cannot bypass Chat's admission ledger, nor can Chat invent provenance for plain runs.
  if (turn === undefined || attempts.length !== rows.length) throw refuse();
  const parents = new Set(attempts.map((attempt) => attempt.turn.chat.after));
  const tails = attempts.filter((attempt) => !parents.has(attempt.runId));
  const tail = tails[0]?.runId ?? null;
  if ((attempts.length > 0 && tails.length !== 1) || turn.chat.after !== tail ||
    attempts.some((attempt) => attempt.turn.chat.turn === turn.chat.turn)) throw refuse();
  const chain = new Map(attempts.map((attempt) => [attempt.runId, attempt.turn.chat.after]));
  const seen = new Set<string>();
  for (let at = tail; at !== null;) {
    if (seen.has(at) || !chain.has(at)) throw omegaAgentHistoryMismatch();
    seen.add(at);
    at = chain.get(at)!;
  }
  if (seen.size !== attempts.length) throw omegaAgentHistoryMismatch();
  const expected = new StudioChatTree(attempts).historyAfter(tail);
  if (canonicalJson(turn.history) !== canonicalJson(expected)) throw refuse();
}

/** Compute only at actual dispatch: a queued run's predecessor may still be executing at enqueue time. */
export async function omegaAgentExpectedRevision(
  ctx: StudioExecutionContext, input: AgentWorkflowRunInput,
  options: { readonly allowRunningTail?: boolean; readonly continuingRunId?: string } = {}
): Promise<number | undefined> {
  if (!isOmegaAgentWorkflow(ctx.fixture.workflow)) return;
  const sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
  // An unnamed run owns a fresh implicit harness session. On resume its own row is the entire ledger,
  // not an empty ledger at revision zero. A named session includes every earlier admitted run as well.
  const current = options.continuingRunId === undefined ? undefined : await runRow(ctx.index, options.continuingRunId);
  if (options.continuingRunId !== undefined && (current === undefined ||
    current.workflowId !== ctx.fixture.workflow.id || !(await omegaAgentRunWasAdmitted(ctx.events, current.id)))) throw omegaAgentHistoryMismatch();
  const rows = sessionId === undefined ? (current === undefined ? [] : [current]) :
    await omegaAgentSessionRuns(ctx.index, ctx.events, ctx.fixture.workflow.id, sessionId);
  return await omegaAgentLedgerRevision(rows, ctx.events, options);
}

function refuse(): StudioProtocolError {
  return new StudioProtocolError("invalid_run", "Omega Agents sessions are append-only; start a new thread to branch", 409);
}
