// Run queue-and-flush.ts against a stand-in collector on 127.0.0.1, then print which runs arrived and
// the status of the run that was sent before it finished.
import { startStandIn } from "../../../stand-in.ts";
import { main as example } from "./queue-and-flush.ts";

interface Span {
  name: string;
  status: { code: number };
}

export async function main() {
  const collector = await startStandIn();
  try {
    await example(collector.url);
    const spans = collector.requests.map((request) => request.body.resourceSpans[0].scopeSpans[0].spans[0] as Span);
    console.log(`collector: ${collector.requests.length} POSTs: ${spans.map((span) => span.name).join(", ")}`);
    const quiet = spans.find((span) => span.name === "invoke_agent d");
    console.log(`invoke_agent d status code: ${quiet?.status.code} (unset: the run had not finished)`);
    return collector;
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
