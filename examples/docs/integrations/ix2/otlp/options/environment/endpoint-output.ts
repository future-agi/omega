// Run endpoint.ts against a stand-in collector on 127.0.0.1 and print, per setting, what happened and
// the path the collector received.
import { startStandIn } from "../../../stand-in.ts";
import { main as example } from "./endpoint.ts";

export async function main() {
  const collector = await startStandIn();
  try {
    const results = await example(collector.url);
    const paths = collector.requests.map((request) => request.path);
    for (const [label, outcome] of Object.entries(results)) {
      const path = outcome === "no exporter" ? "" : `, POST ${paths.shift()}`;
      console.log(`${label.padEnd(24)} ${outcome}${path}`);
    }
    return { results, collector };
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
