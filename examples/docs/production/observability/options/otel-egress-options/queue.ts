// maxQueue: the most events the sink holds. Past it, the oldest whole trace is dropped and counted.
// batchSize: the most spans in one POST; a bigger trace is split after its spans are paired.
import { OtelEgressSink, traceEvent } from "@omega/core";

export async function main(collector = "http://localhost:4318") {
  const egress = new OtelEgressSink({ endpoint: collector, maxQueue: 4, batchSize: 1 }); // (1)

  for (const run of ["a", "b"]) { // (2)
    egress.record(traceEvent(`trace_${run}`, `run_${run}`, "run.started", { agentId: "helper" }));
    egress.record(traceEvent(`trace_${run}`, `run_${run}`, "model.requested", { turn: 1 }));
    egress.record(traceEvent(`trace_${run}`, `run_${run}`, "model.responded", { turn: 1 }));
  }
  egress.record(traceEvent("trace_b", "run_b", "run.finished", { agentId: "helper" })); // (3)

  await egress.flush();
  egress.close();
  return egress.stats();
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
