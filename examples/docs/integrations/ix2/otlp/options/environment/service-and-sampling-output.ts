// Run service-and-sampling.ts against a stand-in collector on 127.0.0.1, then print the resource the
// collector saw on the first POST.
import { startStandIn } from "../../../stand-in.ts";
import { main as example } from "./service-and-sampling.ts";

export async function main() {
  const collector = await startStandIn();
  try {
    await example(collector.url);
    const resource = collector.requests[0]!.body.resourceSpans[0].resource.attributes as { key: string; value: { stringValue: string } }[];
    console.log(`resource: ${resource.map((a) => `${a.key}=${a.value.stringValue}`).join(", ")}`);
    return collector;
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
