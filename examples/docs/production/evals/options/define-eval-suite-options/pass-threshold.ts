// DefineEvalSuiteOptions.passThreshold and judges: the same run, judged by the same two suite-level
// judges, passes or fails depending on the threshold. The echo model answers "Echo: <input>".
import { agent, createOmega, echoModel, type EvalJudgeSpec } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [echoModel()],
    agents: [agent({ name: "Echo desk", instructions: "Repeat the request.", model: "echo" })]
  });
  const judges: EvalJudgeSpec[] = [
    { id: "names-order", kind: "output.contains", params: { text: "A-100" } },
    {
      id: "says-refunded",
      kind: "output.contains",
      params: { text: "refunded" },
      required: false // (1)
    }
  ];
  const cases = [
    { id: "refund", input: "Refund order A-100." },
    { id: "wrong-order", input: "Refund order B-7." }
  ];

  const strict = await app.evaluate({ name: "Strict", judges, cases }); // (2)
  const lenient = await app.evaluate({ name: "Lenient", passThreshold: 0.5, judges, cases }); // (3)
  return { strict, lenient };
}

if (process.argv[1] === import.meta.filename) await main();
