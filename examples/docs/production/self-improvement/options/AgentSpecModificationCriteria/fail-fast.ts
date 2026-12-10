// AgentSpecModificationCriteria: `failFastThreshold`, which sets a failing tool to `fail_fast` in
// the spec's `reliabilityPolicy`. It reads the same failure counts as the fallback-tool criterion.
import { propose, proposeAll, SPEC } from "./propose.ts";

const signals = { toolFailures: { search_kb: 3, lookup_order: 1 } };
const fallbackTools = { search_kb: "search_faq_cache" };

export async function main() {
  const lines = proposeAll(signals, {
    "threshold 3": { failFastThreshold: 3 }, // (1)
    "threshold 1": { failFastThreshold: 1 },
    "with a fallback too": { failFastThreshold: 3, toolFailureThreshold: 3, fallbackTools } // (2)
  });
  const failFast = { ...SPEC, reliabilityPolicy: { perTool: { search_kb: "fail_fast" as const } } };
  lines.push(...propose("already fail_fast", signals, { failFastThreshold: 3 }, failFast).lines);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
