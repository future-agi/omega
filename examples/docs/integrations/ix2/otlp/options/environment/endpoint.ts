// OTLP environment: OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, used as given, else OTEL_EXPORTER_OTLP_ENDPOINT
// with `/v1/traces` appended unless it is already there, is where the traces go. Nothing set, no exporter.
import { resolveOtelEgressFromEnv, traceEvent } from "@omega/core";

export async function exportOneRun(env: Record<string, string | undefined>) {
  const egress = resolveOtelEgressFromEnv(env);
  if (egress === undefined) return "no exporter"; // (1)
  egress.record(traceEvent("trace_demo", "run_demo", "run.started", { agentId: "order-desk" }));
  egress.record(traceEvent("trace_demo", "run_demo", "run.finished", {})); // (2)
  await egress.flush();
  egress.close();
  return `${egress.stats().exported} span exported`;
}

export async function main(collector: string) {
  const settings: Record<string, Record<string, string>> = {
    "nothing set": {},
    "base URL": { OTEL_EXPORTER_OTLP_ENDPOINT: collector },
    "URL ending in /v1/traces": { OTEL_EXPORTER_OTLP_ENDPOINT: `${collector}/v1/traces` },
    "both variables": {
      OTEL_EXPORTER_OTLP_ENDPOINT: `${collector}/shared`,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${collector}/custom/traces` // (3)
    }
  };
  const results: Record<string, string> = {};
  for (const [label, env] of Object.entries(settings)) results[label] = await exportOneRun(env);
  return results;
}
