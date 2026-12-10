// The output block under "Minimal example" on integrations/models/openrouter: runs openrouter.ts
// against recorded OpenRouter replies (no key, no network) and prints where each request went and
// what it carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./openrouter.ts";
import { describeRun } from "./vendor-wire.ts";

export const main = () => describeRun("OPENROUTER_API_KEY", "openrouter:qwen/qwen3-coder", example);

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
