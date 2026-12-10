// Run graph-config.ts with no superstep cap, then with a cap of 2 supersteps.
import { main as example } from "./graph-config.ts";

export async function main() {
  const open = await example();
  const capped = await example(2);
  return { open, capped };
}

if (process.argv[1] === import.meta.filename) await main();
