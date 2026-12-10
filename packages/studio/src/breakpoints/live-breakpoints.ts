// Breakpoints a run can change while it runs: one concern. `PUT /studio/v1/runs/{id}/breakpoints` stores the
// run's breakpoints here, and every attempt reads them through this StudioBreakpointSource: a function core
// calls at every step boundary (and the worker reads again with every event it sends), so a breakpoint set on a
// live run applies from its next step on, and one set on a paused or interrupted run applies to its Continue.
// Until a run has breakpoints of its own here, it keeps the ones its request (or Continue) asked for.

import { assertWorkflowBreakpoints, WorkflowBreakpointError, type AgentWorkflow, type WorkflowBreakpoints } from "@omega/core";
import { StudioProtocolError, type StudioErrorCode } from "@omega/studio-protocol";
import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { assertAdapterBreakpoints, type StudioBreakpointContext, type StudioBreakpointSource } from "../runs/breakpoint-source.js";
import type { SqliteConnection } from "../store/sqlite.js";

export function setupRunBreakpointSchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_run_breakpoints (
      run_id TEXT PRIMARY KEY,
      breakpoints_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export class StudioLiveBreakpoints implements StudioBreakpointSource {
  constructor(private readonly db: SqliteConnection) {}

  /** The breakpoints set on the run through PUT, if any. */
  get(runId: string): WorkflowBreakpoints | undefined {
    const row = this.db.prepare("SELECT breakpoints_json FROM studio_run_breakpoints WHERE run_id = ?").get(runId);
    return row === undefined ? undefined : JSON.parse(String(row.breakpoints_json)) as WorkflowBreakpoints;
  }

  takeStored(runId: string): WorkflowBreakpoints | undefined {
    const row = this.db.prepare("DELETE FROM studio_run_breakpoints WHERE run_id = ? RETURNING breakpoints_json").get(runId);
    return row === undefined ? undefined : JSON.parse(String(row.breakpoints_json)) as WorkflowBreakpoints;
  }

  set(runId: string, breakpoints: WorkflowBreakpoints, at: string): void {
    this.db.prepare(`INSERT INTO studio_run_breakpoints (run_id, breakpoints_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET breakpoints_json = excluded.breakpoints_json, updated_at = excluded.updated_at`)
      .run(runId, JSON.stringify(normalized(breakpoints)), at);
  }

  /** A function read at every step: the run's own breakpoints once set here, else the request's (or none). */
  forAttempt(context: StudioBreakpointContext): () => WorkflowBreakpoints {
    const fallback = context.requested ?? context.stored ?? {};
    return () => {
      const runId = context.runId ?? context.currentRunId?.();
      return (runId === undefined ? undefined : this.get(runId)) ?? fallback;
    };
  }
}

/** Core's typed refusal of breakpoints that could never fire on `workflow`, as a 422 with core's code. */
export function assertLiveBreakpoints(workflow: AgentWorkflow, breakpoints: WorkflowBreakpoints): void {
  // A bridge run's breakpoints name its described native graph's nodes, as on its run request (applied at its next resume).
  if (isBridgeWorkflow(workflow)) { assertAdapterBreakpoints(workflow, breakpoints); return; }
  try {
    assertWorkflowBreakpoints(workflow, breakpoints);
  } catch (error) {
    if (!(error instanceof WorkflowBreakpointError)) throw error;
    const code: StudioErrorCode = error.code === "breakpoint_invalid" ? "invalid_breakpoint" : error.code;
    throw new StudioProtocolError(code, error.message, 422, { reason: error.code, ...(error.nodeId === undefined ? {} : { nodeId: error.nodeId }) });
  }
}

function normalized(breakpoints: WorkflowBreakpoints): WorkflowBreakpoints {
  return { before: [...new Set(breakpoints.before ?? [])], after: [...new Set(breakpoints.after ?? [])] };
}
