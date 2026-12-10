import { toOpenTelemetryGenAIExport, traceEvent } from "@omega/core";

const events = [
  traceEvent("trace_desk", "run_desk", "run.started", { agentId: "order-desk", sessionId: "s-1" }),
  traceEvent("trace_desk", "run_desk", "memory.recalled", { query: "Where is order A-1042?", count: 1 }),
  traceEvent("trace_desk", "run_desk", "run.finished", { toolResults: 0, learningItems: 0 })
];

export async function main(endpoint: string, send: typeof fetch = fetch) {
  const body = toOpenTelemetryGenAIExport(events, {
    eventDataAllowlist: "all" // keep every field of each event, as before
  });
  await send(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
