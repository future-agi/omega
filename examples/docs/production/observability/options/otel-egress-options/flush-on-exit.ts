// flushOnExit: send what is still queued when the process is about to exit.
import { OtelEgressSink, traceEvent } from "@omega/core";

export async function main(collector = "http://localhost:4318", flushOnExit = true) {
  const egress = new OtelEgressSink({ endpoint: collector, flushOnExit }); // (1)
  egress.record(traceEvent("trace_1", "run_1", "run.started", { agentId: "helper" })); // (2)
  return egress;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
