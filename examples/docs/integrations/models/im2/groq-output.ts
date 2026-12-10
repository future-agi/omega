// The output block under "Minimal example" on integrations/models/groq: runs groq.ts
// against recorded Groq replies (no key, no network) and prints where each request went and what it
// carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./groq.ts";
import { describeRun } from "./vendor-wire.ts";

export const main = () => describeRun("GROQ_API_KEY", "groq:openai/gpt-oss-120b", example);

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
