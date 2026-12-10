// OTLP environment: OMEGA_OTEL_MAX_QUEUE caps buffered events, OMEGA_OTEL_FLUSH_MS sends a trace
// that has gone quiet, and OMEGA_OTEL_BATCH_SIZE caps the spans in one POST.
import { resolveOtelEgressFromEnv, traceEvent } from "@omega/core";
import { setTimeout as sleep } from "node:timers/promises";

const event = (run: string, kind: "run.started" | "run.finished") =>
  traceEvent(`trace_${run}`, `run_${run}`, kind, { agentId: run });
const started = (run: string) => event(run, "run.started");
const finished = (run: string) => event(run, "run.finished");

export async function main(collector: string) {
  const env = (extra: Record<string, string>) => ({
    OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    ...extra
  });

  const small = resolveOtelEgressFromEnv(env({ OMEGA_OTEL_MAX_QUEUE: "2" }))!;
  for (const run of ["a", "b", "c"]) small.record(started(run)); // (1)
  await small.flush();
  small.close();
  const { exported, dropped } = small.stats();
  console.log(`max queue 2: ${exported} unfinished runs exported, ${dropped.queue_full} dropped`);

  const quick = resolveOtelEgressFromEnv(env({ OMEGA_OTEL_FLUSH_MS: "100" }))!;
  quick.record(started("d")); // (2)
  await sleep(300);
  await quick.flush();
  quick.close();
  console.log(`flush after 100 ms idle: ${quick.stats().exported} span sent unfinished`);

  const batch = resolveOtelEgressFromEnv(env({ OMEGA_OTEL_BATCH_SIZE: "1" }))!;
  const recalled = traceEvent("trace_e", "run_e", "memory.recalled", { count: 1 });
  for (const recorded of [started("e"), recalled, finished("e")]) batch.record(recorded); // (3)
  await batch.flush();
  batch.close();
  console.log(`batch size 1: ${batch.stats().exported} spans, one POST each`);
}
