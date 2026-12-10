import type { ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { GatewayEvidenceRow } from "./gateway-evidence.js";
import { useGatewayEvidence } from "./useGatewayEvidence.js";
import "./gateway-evidence.css";

/**
 * A step-only row (a failed workflow step, no model invocation) has no model, turn or runtime id: say so plainly and
 * show no turn. It stays under its own node, which the node panel filters on and every row names.
 */
function contextLine(request: GatewayEvidenceRow["request"], nodeId: string, index: number): string {
  return [`Request ${index + 1}`, request.model ?? "Model unknown", ...(request.turn === null ? [] : [`turn ${request.turn}`]), `node ${nodeId}`].join(" · ");
}

export function GatewayEvidenceRows({ rows }: { readonly rows: readonly GatewayEvidenceRow[] }): ReactElement {
  if (rows.length === 0) return <p className="quiet">Gateway evidence is unavailable for this run.</p>;
  return <ol className="gateway-evidence-rows" aria-label="Recorded gateway requests">
    {rows.map(({ request, nodeId }, index) => <li key={request.requestKey}>
      <p className="gateway-evidence-context">{contextLine(request, nodeId, index)}</p>
      <dl>
        <dt>Execution</dt><dd>{request.executionId}</dd>
        <dt>Runtime</dt><dd>{request.runtimeRunId ?? "unknown"}</dd>
        <dt>Call</dt><dd>{request.callId}</dd>
      </dl>
      <p>{`Provider request attempted: ${request.evidence.dispatched === true ? "yes" : request.evidence.dispatched === false ? "no" : "unknown"}`}</p>
      <p>{`Gateway request ${request.evidence.gatewayRequestId ?? "unknown"}`}</p>
      <p>{`Your request id ${request.evidence.clientRequestId ?? "unknown"}`}</p>
    </li>)}
  </ol>;
}

/**
 * Legacy/minimal connections have no run-event API. Do not mount read admission until there is a target and transport.
 * `onlyRecorded`: nothing at all when no gateway request was recorded (a run that did not go through the one-key gateway).
 */
export function GatewayEvidencePanel({ runId, nodeId, onlyRecorded }: {
  readonly runId: string | undefined; readonly nodeId?: string; readonly onlyRecorded?: boolean;
}): ReactElement | null {
  const { connection } = useConnection();
  if (typeof runId !== "string" || runId.trim() === "" || typeof connection.api?.streamRun !== "function") return null;
  return <ConnectedGatewayEvidencePanel runId={runId} {...(nodeId === undefined ? {} : { nodeId })} onlyRecorded={onlyRecorded === true} />;
}

// A separate child keeps hook order stable when capability/target availability changes and disposes its read on unmount.
function ConnectedGatewayEvidencePanel({ runId, nodeId, onlyRecorded }: { readonly runId: string; readonly nodeId?: string; readonly onlyRecorded: boolean }): ReactElement | null {
  const evidence = useGatewayEvidence(runId);
  const rows = nodeId === undefined ? evidence.rows : evidence.rows.filter((row) => row.nodeId === nodeId);
  if (onlyRecorded && rows.length === 0 && !evidence.failed) return null;
  return <section className="gateway-evidence" aria-label="Gateway evidence" data-testid="gateway-evidence">
    <h3>Gateway evidence</h3>
    <p className="quiet">{nodeId === undefined ? "Requests recorded for this run" : "Requests recorded for this node"}</p>
    <GatewayEvidenceRows rows={rows} />
    {evidence.failed && <p className="quiet" role="status">Could not refresh gateway evidence. Previously recorded requests are still shown.</p>}
  </section>;
}
