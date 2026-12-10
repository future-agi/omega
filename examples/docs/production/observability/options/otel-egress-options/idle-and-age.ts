// flushIntervalMs, maxTraceAgeMs and now: when a trace that has not ended is sent anyway.
import { OtelEgressSink, traceEvent } from "@omega/core";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main(collector = "http://localhost:4318") {
  let clock = 0;
  const egress = new OtelEgressSink({
    endpoint: collector,
    flushIntervalMs: 50, // (1)
    maxTraceAgeMs: 1_000, // (2)
    now: () => clock // (3)
  });
  const event = (run: string, kind: "run.started" | "model.requested") =>
    egress.record(traceEvent(`trace_${run}`, `run_${run}`, kind, { agentId: run, turn: 1 }));

  event("quiet", "run.started");
  event("busy", "run.started");
  clock = 40;
  event("busy", "model.requested");
  clock = 60;
  await pause(250); // (4)
  const afterIdle = egress.stats();

  clock = 990;
  event("busy", "model.requested");
  clock = 1_000;
  await pause(250); // (5)
  const afterAge = egress.stats();

  egress.close();
  return { afterIdle, afterAge };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
