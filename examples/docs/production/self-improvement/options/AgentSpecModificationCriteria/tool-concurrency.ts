// AgentSpecModificationCriteria: `toolConcurrencyThreshold` with `targetToolConcurrency`, which
// raises the spec's `toolConcurrency` when turns fan out to many tool calls.
import { propose, proposeAll, SPEC } from "./propose.ts";

const signals = { toolCallsPerTurn: 3 }; // (1)

export async function main() {
  const lines = proposeAll(signals, {
    "threshold 2": { toolConcurrencyThreshold: 2 }, // (2)
    "threshold 2, target 6": { toolConcurrencyThreshold: 2, targetToolConcurrency: 6 },
    "threshold 4": { toolConcurrencyThreshold: 4 }
  });
  const atFour = { ...SPEC, toolConcurrency: 4 }; // (3)
  const criteria = { toolConcurrencyThreshold: 2 };
  lines.push(...propose("spec already at 4", signals, criteria, atFour).lines);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
