// EvalJudgeSpec: id, kind, params, threshold, weight and required, on one echoed answer:
// "Echo: Refund order A-100 today."
import { agent, createOmega, echoModel, type EvalJudgeSpec } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [echoModel()],
    agents: [agent({ name: "Echo desk", instructions: "Repeat the request.", model: "echo" })]
  });
  const judges: EvalJudgeSpec[] = [
    {
      id: "facts",
      kind: "output.contains",
      params: { all: ["A-100", "refunded", "today"] }, // (1)
      threshold: 0.6 // (2)
    },
    { kind: "output.regex", params: { pattern: "^Echo: Refund" } }, // (3)
    {
      id: "polite",
      kind: "output.contains",
      params: { text: "please" },
      weight: 0.5, // (4)
      required: false
    }
  ];
  const cases = [{ id: "refund", input: "Refund order A-100 today." }];

  const optionalPolite = await app.evaluate({
    name: "Optional politeness",
    passThreshold: 0.6,
    judges,
    cases
  });
  const requiredPolite = await app.evaluate({
    name: "Required politeness",
    passThreshold: 0.6,
    judges: judges.map((j) => (j.id === "polite" ? { ...j, required: true } : j)), // (5)
    cases
  });
  return { optionalPolite, requiredPolite };
}

if (process.argv[1] === import.meta.filename) await main();
