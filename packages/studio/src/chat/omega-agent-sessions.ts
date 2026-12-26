// A thread delete revokes its harness session; erasing the saved transcript is offered through the adapter (purgeOmegaAgentSessions).
// Kept separately from run/link rows so deleting those rows can never resurrect the conversation.
import type { StudioDevStore } from "../store/dev-store.js";
import type { SqliteConnection } from "../store/sqlite.js";
import { sessionRuns, sessionRunsSync } from "../runs/run-row.js";
import { sqliteRunCore } from "../runs/sqlite-run-store.js";
import { isOmegaAgentWorkflow } from "./omega-agent-admission.js";

export function setupOmegaAgentSessionSchema(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_deleted_agent_sessions (
    workflow_id TEXT NOT NULL, session_id TEXT NOT NULL, deleted_at TEXT NOT NULL,
    PRIMARY KEY (workflow_id, session_id)
  ) WITHOUT ROWID`);
}

export function omegaAgentSessionDeleted(db: SqliteConnection, workflowId: string, sessionId: string): boolean {
  return db.prepare("SELECT 1 AS present FROM studio_deleted_agent_sessions WHERE workflow_id = ? AND session_id = ?")
    .get(workflowId, sessionId) !== undefined;
}

/** Call BEFORE deleting links/rows. Recorded workflows remain authoritative after a manifest reload. */
/**
 * `tombstoneOmegaAgentThread` for a store whose runs are not in this file (a run store URL): the thread's links and the runs
 * that name it as their session are read through the run store seam, and the tombstones are written to this file, where an
 * Omega Agents session's deletion is kept.
 */
export async function tombstoneOmegaAgentThreadOnSeam(
  store: StudioDevStore, threadId: string, currentWorkflowId?: string
): Promise<readonly { readonly workflowId: string; readonly sessionId: string }[]> {
  const pairs = new Map<string, { workflowId: string; sessionId: string }>();
  const add = (workflowId: string, sessionId: string) => pairs.set(JSON.stringify([workflowId, sessionId]), { workflowId, sessionId });
  if (currentWorkflowId !== undefined) add(currentWorkflowId, threadId);
  const linked = new Set(await store.records.threads.runsOf(threadId));
  for (const row of await sessionRuns(store.runStore.index, { session: threadId, runs: [...linked] })) {
    if (!isOmegaAgentWorkflow(row.workflow)) continue;
    const sessionId = Object.hasOwn(row.input, "sessionId") ? row.input.sessionId : undefined;
    if (sessionId !== undefined && (linked.has(row.id) || sessionId === threadId)) add(row.workflowId, sessionId);
  }
  const statement = store.sqlite.prepare("INSERT OR IGNORE INTO studio_deleted_agent_sessions (workflow_id, session_id, deleted_at) VALUES (?, ?, ?)");
  for (const { workflowId, sessionId } of pairs.values()) statement.run(workflowId, sessionId, store.clock().toISOString());
  return [...pairs.values()];
}

export function tombstoneOmegaAgentThread(store: StudioDevStore, threadId: string, currentWorkflowId?: string): readonly { readonly workflowId: string; readonly sessionId: string }[] {
  const pairs = new Map<string, { workflowId: string; sessionId: string }>();
  const add = (workflowId: string, sessionId: string) => pairs.set(JSON.stringify([workflowId, sessionId]), { workflowId, sessionId });
  if (currentWorkflowId !== undefined) add(currentWorkflowId, threadId);
  const linked = new Set(store.threads.runsOf(threadId));
  // sync: runs inside the thread delete's sqliteTransaction (routes/threads.ts remove) and its sync revocation retry.
  for (const row of sessionRunsSync(sqliteRunCore(store.runStore.index, store.runStore.events).index, { session: threadId, runs: [...linked] })) {
    if (!isOmegaAgentWorkflow(row.workflow)) continue;
    const sessionId = Object.hasOwn(row.input, "sessionId") ? row.input.sessionId : undefined;
    if (sessionId !== undefined && (linked.has(row.id) || sessionId === threadId)) add(row.workflowId, sessionId);
  }
  const statement = store.sqlite.prepare("INSERT OR IGNORE INTO studio_deleted_agent_sessions (workflow_id, session_id, deleted_at) VALUES (?, ?, ?)");
  for (const { workflowId, sessionId } of pairs.values()) statement.run(workflowId, sessionId, store.clock().toISOString());
  return [...pairs.values()];
}
