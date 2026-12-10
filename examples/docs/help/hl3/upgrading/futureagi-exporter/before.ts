import { FutureAgiTraceExporter, type TraceEvent } from "@omega/core";

// Posts a finished run's trace to your own collector, with a bearer token.
export async function main(endpoint: string, token: string, events: readonly TraceEvent[]) {
  const exporter = new FutureAgiTraceExporter({ endpoint, apiKey: token });
  const response = await exporter.export(events);
  exporter.close();
  return response.status;
}
