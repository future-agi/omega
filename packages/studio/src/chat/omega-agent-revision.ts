// Prove that the complete admission ledger reaches the harness position we are about to use.
// Admission records the BEFORE revision; the final public snapshot records AFTER. Comparing only
// the tail's before-revision would reject every healthy continuation, because execution advances it.
import { StudioProtocolError, studioChatTurnOf } from "@omega/studio-protocol";
import type { StudioRunEventStore } from "../runs/run-store.js";
import type { StudioRunIndexEntry } from "../runs/run-index.js";

export function omegaAgentHistoryMismatch(): StudioProtocolError {
  return new StudioProtocolError("invalid_run", "Omega Agents conversation history no longer matches its harness session; start a new thread", 409,
    { refusal: "omega_agent_history_mismatch" });
}

/** Own data only: revisions and admission positions are durable provenance, not inherited defaults. */
function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, name)
    ? (value as Record<string, unknown>)[name] : undefined;
}
function revision(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The expected CURRENT revision, checked against the harness in the adapter before its first event.
 * An interrupt may validate a running tail's admission, but cannot yet know its final revision.
 */
export async function omegaAgentLedgerRevision(
  rows: readonly StudioRunIndexEntry[], events: StudioRunEventStore,
  options: { readonly allowRunningTail?: boolean; readonly continuingRunId?: string } = {}
): Promise<number | undefined> {
  const positions = [];
  for (const row of rows) {
    const start = (await events.list(row.id)).find(({ event }) => event.kind === "workflow.started")?.event;
    const admission = field(field(start, "metadata"), "omegaAgentAdmission");
    const before = revision(field(admission, "sessionRevision"));
    const turn = studioChatTurnOf(row.input.input);
    if (before === undefined || (turn !== undefined &&
      (field(admission, "turn") !== turn.chat.turn || field(admission, "after") !== turn.chat.after))) throw omegaAgentHistoryMismatch();
    const output = row.steps.filter((step) => step.kind === "agent").at(-1)?.output;
    const after = revision(field(field(output, "omegaAgentSession"), "revision"));
    positions.push({ row, before, after, parent: turn?.chat.after });
  }
  positions.sort((a, b) => a.before - b.before);
  if (options.continuingRunId !== undefined && positions.at(-1)?.row.id !== options.continuingRunId) throw omegaAgentHistoryMismatch();
  let expected = 0;
  let parent: string | null = null;
  for (const position of positions) {
    // Covers a lost prefix, an interior hole, duplicate positions, and a broken Chat parent chain.
    if (position.before !== expected || (position.parent !== undefined && position.parent !== parent)) throw omegaAgentHistoryMismatch();
    if (options.allowRunningTail && position.row.status === "running") {
      if (position !== positions.at(-1)) throw omegaAgentHistoryMismatch();
      return undefined; // Its predecessor chain is proven; recheck its final snapshot after cancellation.
    }
    // A missing/unfinalized snapshot cannot prove a durable conversation position. Refuse, never guess.
    if (position.after === undefined || position.after <= position.before) throw omegaAgentHistoryMismatch();
    expected = position.after;
    parent = position.row.id;
  }
  return expected;
}
