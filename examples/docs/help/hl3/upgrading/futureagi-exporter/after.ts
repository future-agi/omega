import { toOpenTelemetryGenAIExport, type TraceEvent } from "@omega/core";

// Posts a finished run's trace to your own collector, with a bearer token.
export async function main(endpoint: string, token: string, events: readonly TraceEvent[]) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(toOpenTelemetryGenAIExport(events))
  });
  if (!response.ok) throw new Error(`Trace export failed: ${response.status} ${await response.text()}`);
  return response.status;
}
