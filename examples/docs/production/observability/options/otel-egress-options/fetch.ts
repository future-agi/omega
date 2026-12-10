// fetch: the function the sink posts with. Here it adds a timeout, which the sink has none of.
import { OtelEgressSink, traceEvent } from "@omega/core";

export async function main(collector = "http://localhost:4318", timeoutMs = 2_000) {
  const egress = new OtelEgressSink({
    endpoint: collector,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }) // (1)
  });
  egress.record(traceEvent("trace_1", "run_1", "run.started", { agentId: "helper" }));
  egress.record(traceEvent("trace_1", "run_1", "run.finished", { agentId: "helper" }));
  await egress.flush();
  egress.close();
  return egress.stats();
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
