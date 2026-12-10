// The output block under "Minimal example" on integrations/models/mistral: runs mistral.ts
// against recorded Mistral replies (no key, no network) and prints where each request went and what
// it carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./mistral.ts";
import { describeRun } from "./vendor-wire.ts";

export const main = () => describeRun("MISTRAL_API_KEY", "mistral:mistral-large-latest", example);

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
