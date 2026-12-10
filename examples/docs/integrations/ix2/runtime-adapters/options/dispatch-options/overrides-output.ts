// Run overrides.ts with a primary runtime that never answers and a standby that does.
import { startStandIn } from "../../../stand-in.ts";
import { startStandInRuntime } from "../../stand-in-runtime.ts";
import { main as example } from "./overrides.ts";

export async function main() {
  const primary = await startStandIn(() => new Promise(() => {}));
  const standby = await startStandInRuntime();
  try {
    const result = await example(primary.url, standby.url);
    const [invoke, poll] = standby.requests;
    console.log(`standby got x-request-id ${invoke!.headers["x-request-id"]}; poll ${poll!.method} ${poll!.path}`);
    return { result, primary, standby };
  } finally {
    await primary.close();
    await standby.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
