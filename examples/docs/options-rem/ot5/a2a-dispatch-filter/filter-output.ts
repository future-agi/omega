// Run filter.ts on the store dispatches.ts fills.
import { filledStore } from "./dispatches.ts";
import { main as example } from "./filter.ts";

export async function main() {
  return example(await filledStore());
}

if (process.argv[1] === import.meta.filename) await main();
