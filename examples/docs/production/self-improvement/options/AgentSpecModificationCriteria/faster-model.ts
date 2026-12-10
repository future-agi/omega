// AgentSpecModificationCriteria: `latencyMsThreshold` with `fasterModel`, which switches the spec's
// `model` when the measured latency is too high.
import { proposeAll } from "./propose.ts";

const signals = { latencyMsP95: 4200 }; // (1)
const fasterModel = "groq:openai/gpt-oss-120b";

export async function main() {
  const lines = proposeAll(signals, {
    "threshold 3000 ms": { latencyMsThreshold: 3000, fasterModel }, // (2)
    "threshold 5000 ms": { latencyMsThreshold: 5000, fasterModel },
    "no fasterModel": { latencyMsThreshold: 3000 },
    "fasterModel is current": { latencyMsThreshold: 3000, fasterModel: "openai:gpt-4o-mini" } // (3)
  });
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
