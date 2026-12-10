// AgentSpecModificationCriteria: `toolFailureThreshold` with `fallbackTools`, which adds a fallback
// tool to the spec's `tools` when a tool keeps failing.
import { proposeAll } from "./propose.ts";

const signals = { toolFailures: { search_kb: 3, lookup_order: 1 } }; // (1)
const fallbackTools = { search_kb: "search_faq_cache", lookup_order: "lookup_order_replica" };
const alreadyATool = { search_kb: "lookup_order" };

export async function main() {
  const lines = proposeAll(signals, {
    "threshold 2": { toolFailureThreshold: 2, fallbackTools }, // (2)
    "threshold 4": { toolFailureThreshold: 4, fallbackTools },
    "no fallbackTools": { toolFailureThreshold: 2 }, // (3)
    "fallback already a tool": { toolFailureThreshold: 2, fallbackTools: alreadyATool } // (4)
  });
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
