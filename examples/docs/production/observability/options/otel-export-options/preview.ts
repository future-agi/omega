// OTelExportOptions: `toOpenTelemetryGenAIExport` builds Omega's own GenAI span document
// with no network. `semconvStability` only labels the export; the spans are the same either way. Event
// data is filtered through the attribute allowlist unless `eventDataAllowlist` widens it.
import { toOpenTelemetryGenAIExport, traceEvent } from "@omega/core";

const events = [
  traceEvent("trace_demo", "run_demo", "run.started", { agentId: "order-desk", sessionId: "s-1" }),
  traceEvent("trace_demo", "run_demo", "memory.recalled", { query: "Where is A-1042?", count: 1 }),
  traceEvent("trace_demo", "run_demo", "run.finished", { toolResults: 0, learningItems: 0 })
];

export async function main() {
  const latest = toOpenTelemetryGenAIExport(events, {
    serviceName: "order-desk", // (1)
    serviceVersion: "2.3.0"
  });
  const compat = toOpenTelemetryGenAIExport(events, { semconvStability: "omega_compat" }); // (2)
  const full = toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }); // (3)

  for (const [label, body] of [["latest", latest], ["compat", compat]] as const) {
    const { attributes } = body.resource;
    const optIn = attributes["otel.semconv_stability.opt_in"];
    console.log(`${label}: ${attributes["service.name"]} ${attributes["service.version"]}, ${optIn}`);
  }
  console.log(`spans: ${latest.spans.map((span) => span.name).join(", ")}`);
  const recall = latest.spans.find((span) => span.name === "memory.recalled");
  const fullRecall = full.spans.find((span) => span.name === "memory.recalled");
  console.log(`memory.recalled carries the query: ${recall?.attributes.query ?? "no"}`); // (4)
  console.log(`with "all": ${fullRecall?.attributes.query ?? "no"}`);
  return { latest, compat, full };
}

if (process.argv[1] === import.meta.filename) await main();
