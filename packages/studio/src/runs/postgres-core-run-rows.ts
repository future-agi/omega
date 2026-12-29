// What a list of runs reads of core's run records (core-run-rows.ts) on the Postgres store. A record is one jsonb value, so
// reading any field of it reads all of it in the database: a list asks only for the row's version (the transaction that last
// wrote the row) and has the facts of new versions taken out there, so no whole record crosses the network for a list.

import {
  workflowRunBreakpointPause,
  type AgentWorkflow,
  type AgentWorkflowRunStatus,
  type JsonObject,
  type WorkflowRunRecord,
} from "@omega/core";
import { studioChatTurnOf } from "@omega/studio-protocol";
import {
  recordWithoutCheckpoints,
  type StudioCoreRunFacts,
  type StudioCoreRunRow,
  type StudioCoreRunRows,
} from "./core-run-rows.js";
import { query, type PostgresPool } from "./postgres-connection.js";
import { ownField } from "../own-fields.js";

export class PostgresStudioCoreRunRows implements StudioCoreRunRows {
  constructor(private readonly pool: PostgresPool) {}

  async rows(ids?: readonly string[]): Promise<StudioCoreRunRow[]> {
    const { rows } = await query(
      this.pool,
      "list core's runs",
      `SELECT id, status, xmin::text AS version FROM omega_workflow_runs
      ${ids === undefined ? "" : "WHERE id = ANY($1::text[])"} ORDER BY created_at COLLATE "C" ASC, id COLLATE "C" ASC`,
      ids === undefined ? [] : [[...ids]],
    );
    return rows.map((row) => ({
      id: String(row.id),
      status: String(ownField(row, "status")) as AgentWorkflowRunStatus,
      version: String(row.version),
    }));
  }

  async withoutCheckpoints(id: string): Promise<WorkflowRunRecord | undefined> {
    const { rows } = await query(
      this.pool,
      "read a core run for a list",
      `SELECT record #- '{run,checkpoints}' #- '{streamEvents}' AS record FROM omega_workflow_runs
      WHERE id = $1 AND jsonb_typeof(record) = 'object' AND NOT record ? '__omegaDeltaCheckpoints'`,
      [id],
    );
    return recordWithoutCheckpoints(rows[0]?.record);
  }

  async facts(ids: readonly string[]): Promise<Map<string, StudioCoreRunFacts>> {
    // `|| '{}'` in a subquery the planner keeps apart (OFFSET 0) unpacks each record once for all the fields taken from it. A
    // record whose checkpoints core appends in rows of their own is left out: core's own read puts it together.
    const { rows } = await query(
      this.pool,
      "read core's runs for a list",
      `SELECT id, status, r->>'workflowId' AS workflow_id, r->>'traceId' AS trace_id,
        r->>'createdAt' AS created_at, r->>'updatedAt' AS updated_at, r->'workflow' AS workflow,
        jsonb_path_query_array(r, '$.run.checkpoints[*].id') AS checkpoint_ids,
        CASE WHEN status = 'waiting' THEN r#>'{run,output,waiting}' END AS waiting,
        CASE WHEN jsonb_typeof(r#>'{input,input,message}') = 'string' AND jsonb_typeof(r#>'{input,input,history}') = 'array' THEN r#>'{input,input,chat}' END AS chat
      FROM (SELECT id, status, record || '{}'::jsonb AS r FROM omega_workflow_runs WHERE id = ANY($1::text[]) OFFSET 0) AS records
      WHERE jsonb_typeof(r) = 'object' AND NOT r ? '__omegaDeltaCheckpoints'`,
      [[...ids]],
    );
    const found = new Map<string, StudioCoreRunFacts>();
    for (const row of rows) {
      const { workflow, checkpoint_ids: checkpointIds } = row;
      if (
        ![row.workflow_id, row.trace_id, row.created_at, row.updated_at].every(
          (value) => typeof value === "string",
        )
      )
        continue;
      if (typeof workflow !== "object" || workflow === null || !Array.isArray(checkpointIds))
        continue;
      const id = String(row.id),
        status = String(ownField(row, "status")) as AgentWorkflowRunStatus,
        last: unknown = checkpointIds.at(-1),
        // The talk before the message stays in the database: only its place is asked for.
        chat = studioChatTurnOf({ message: "", history: [], chat: row.chat })?.chat;
      found.set(id, {
        id,
        status,
        workflowId: String(row.workflow_id),
        traceId: String(row.trace_id),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        workflow: workflow as AgentWorkflow,
        checkpointIds: checkpointIds.map(String),
        ...(chat === undefined ? {} : { chat }),
        paused:
          workflowRunBreakpointPause({
            status,
            output: { waiting: (row.waiting ?? null) as JsonObject | null },
            checkpoints: last === undefined ? [] : [{ id: String(last) }],
          } as unknown as Parameters<typeof workflowRunBreakpointPause>[0]) !== undefined,
      });
    }
    return found;
  }
}
