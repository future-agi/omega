// OTLP environment: OTEL_SERVICE_NAME names the service; OTEL_TRACES_SAMPLER_ARG keeps that share of
// traces, whole; the second argument sets what no variable covers, here the service version.
import { resolveOtelEgressFromEnv, traceEvent } from "@omega/core";

async function exportTenRuns(env: Record<string, string>, overrides = {}) {
  const egress = resolveOtelEgressFromEnv(env, overrides)!;
  for (let run = 0; run < 10; run += 1) {
    for (const kind of ["run.started", "run.finished"] as const) {
      egress.record(traceEvent(`trace_${run}`, `run_${run}`, kind, { agentId: "order-desk" }));
    }
  }
  await egress.flush();
  egress.close();
  return egress.stats();
}

export async function main(collector: string) {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: collector, OTEL_SERVICE_NAME: "order-desk" }; // (1)
  const cases: [string, Record<string, string>][] = [
    ["every trace", env],
    ["ratio 0.5", { ...env, OTEL_TRACES_SAMPLER_ARG: "0.5" }], // (2)
    ["ratio 0", { ...env, OTEL_TRACES_SAMPLER_ARG: "0" }],
    ["ratio 1.5 (invalid)", { ...env, OTEL_TRACES_SAMPLER_ARG: "1.5" }] // (3)
  ];
  for (const [label, settings] of cases) {
    const stats = await exportTenRuns(settings, { serviceVersion: "2.3.0" }); // (4)
    const kept = `${stats.exported} of 10 runs exported`;
    console.log(`${label.padEnd(20)} ${kept}, ${stats.dropped.sampled_out} events dropped`);
  }
}
