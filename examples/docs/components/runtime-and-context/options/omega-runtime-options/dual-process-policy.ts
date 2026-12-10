// DualProcessRuntimeOptions: `policy` moves the thresholds the router compares a signal with, and
// `verify` checks a fast answer and sends the call to the slow path when the check fails.
import {
  InMemoryTraceSink,
  runAgent,
  type DualProcessRuntimeOptions,
  type DualProcessSignal
} from "@omega/core";

type Case = Pick<DualProcessRuntimeOptions, "policy" | "verify"> & { signal: DualProcessSignal };

export const CASES: Record<string, Case> = {
  "default thresholds": { signal: { novelty: 0.5, confidence: 0.7, risk: "low" } },
  "noveltyThreshold 0.4": {
    signal: { novelty: 0.5, risk: "low" },
    policy: { noveltyThreshold: 0.4 } // (1)
  },
  "confidenceThreshold 0.8": {
    signal: { novelty: 0.1, confidence: 0.7, risk: "low" },
    policy: { confidenceThreshold: 0.8 }
  },
  "escalateOnUnknownConfidence": {
    signal: { novelty: 0.1, risk: "low" },
    policy: { escalateOnUnknownConfidence: true } // (2)
  },
  "escalateOnHighRisk false": {
    signal: { novelty: 0.1, risk: "high" },
    policy: { escalateOnHighRisk: false }
  },
  "verify fails": {
    signal: { novelty: 0.1, risk: "low", metacognitiveCheckAvailable: true }, // (3)
    verify: (fast) => !String(fast.content).includes("today") // (4)
  }
};

export async function main() {
  const lines: string[] = [];
  for (const [label, { signal, ...options }] of Object.entries(CASES)) {
    const trace = new InMemoryTraceSink();
    await runAgent(
      { name: "Desk", instructions: "Answer the customer.", model: "openai:gpt-4o-mini" },
      "Where is my order?",
      {
        trace,
        dualProcess: {
          deriveSignal: () => signal,
          fast: () => ({ content: "It ships today." }),
          slow: () => ({ content: "A specialist will check your order." }),
          ...options
        }
      }
    );
    const routed = trace.events.find((event) => event.kind === "model.dual_process.routed")!.data;
    const escalated = routed.escalated ? ", escalated" : "";
    lines.push(`${label.padEnd(28)} ${routed.path} (${routed.reason}${escalated})`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
