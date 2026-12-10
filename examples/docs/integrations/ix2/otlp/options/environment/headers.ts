// OTLP environment: OTEL_EXPORTER_OTLP_HEADERS is `key=value` pairs separated by commas, with keys
// and values percent-decoded. parseOtlpHeaders is the parser resolveOtelEgressFromEnv uses.
import { parseOtlpHeaders, resolveOtelEgressFromEnv, traceEvent } from "@omega/core";

export const EXAMPLES = [
  "authorization=Bearer%20collector-token,x-scope-orgid=acme", // (1)
  "x-note=100%", // (2)
  "authorization,=orphan,x-tenant=acme", // (3)
  ""
];

export async function main(collector: string) {
  for (const raw of EXAMPLES) {
    console.log(`${JSON.stringify(raw)} -> ${JSON.stringify(parseOtlpHeaders(raw))}`);
  }

  const egress = resolveOtelEgressFromEnv({
    OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    OTEL_EXPORTER_OTLP_HEADERS: EXAMPLES[0]
  });
  egress?.record(traceEvent("trace_demo", "run_demo", "run.started", { agentId: "order-desk" }));
  egress?.record(traceEvent("trace_demo", "run_demo", "run.finished", {}));
  await egress?.flush();
  egress?.close();
}
