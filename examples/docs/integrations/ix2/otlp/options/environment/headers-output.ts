// Run headers.ts against a stand-in collector on 127.0.0.1, then print the headers the POST carried.
import { startStandIn } from "../../../stand-in.ts";
import { main as example } from "./headers.ts";

export async function main() {
  const collector = await startStandIn();
  try {
    await example(collector.url);
    const [post] = collector.requests;
    console.log(`collector got authorization: ${post!.headers.authorization}`);
    console.log(`collector got x-scope-orgid: ${post!.headers["x-scope-orgid"]}`);
    return collector;
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
