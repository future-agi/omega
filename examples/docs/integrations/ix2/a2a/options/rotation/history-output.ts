// Run history.ts on three daily checks of the FX desk's card (see days.ts).
import { days } from "./days.ts";
import { main as example } from "./history.ts";

export async function main() {
  return example(days());
}

if (process.argv[1] === import.meta.filename) await main();
