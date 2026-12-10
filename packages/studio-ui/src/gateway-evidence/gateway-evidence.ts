// A display projection, never an execution or settlement authority. Endpoint scope is supplied by the admitted read.
import { parseStudioGatewayRequests, parseStudioModelGatewayEvent, type StudioGatewayRequest } from "@omega/studio-protocol/client";

export interface GatewayEvidenceRow {
  readonly runId: string;
  readonly nodeId: string;
  readonly sequence: number;
  readonly request: StudioGatewayRequest;
}
function own(value: unknown, field: string): unknown {
  try { return typeof value === "object" && value !== null && Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined; }
  catch { return undefined; }
}

/** First final wins, including final unknown. Pending may upgrade once; replay is idempotent. */
export function foldGatewayEvidence(
  before: readonly GatewayEvidenceRow[], runId: string, event: unknown, sequence: number
): readonly GatewayEvidenceRow[] {
  let rows = before.every((row) => row.runId === runId) ? before : before.filter((row) => row.runId === runId);
  const early = parseStudioModelGatewayEvent(event);
  let requests: readonly StudioGatewayRequest[] = [];
  let nodeId: string;
  if (early !== undefined) {
    requests = [early.metadata.gatewayRequest]; nodeId = early.nodeId;
  } else {
    if (own(event, "kind") !== "studio.model.called") return rows;
    const node = own(event, "nodeId"), execution = own(event, "workflowRunId");
    if (typeof node !== "string" || node === "" || typeof execution !== "string" || execution === "") return rows;
    nodeId = node;
    const call = own(own(event, "metadata"), "modelCall"), callId = own(call, "callId");
    requests = parseStudioGatewayRequests(own(call, "gatewayRequests"))
      .filter((request) => request.callId === callId && request.executionId === execution);
  }
  for (const request of requests) {
    const at = rows.findIndex((row) => row.request.requestKey === request.requestKey);
    if (at < 0) { rows = [...rows, { runId, nodeId, sequence, request }]; continue; }
    const prior = rows[at]!;
    if (prior.request.phase === "final" || request.phase === "pending" || prior.nodeId !== nodeId ||
      prior.request.callId !== request.callId || prior.request.executionId !== request.executionId ||
      prior.request.runtimeRunId !== request.runtimeRunId) continue;
    rows = rows.map((row, index) => index === at ? { ...row, request } : row);
  }
  return rows;
}
