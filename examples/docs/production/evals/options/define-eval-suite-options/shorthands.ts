// DefineEvalSuiteOptions: the shorthands `app.evaluate` accepts. The echo model repeats the input
// ("Echo: <input>"), so what each case's judges read is known in advance.
import { agent, createOmega, echoModel, type ModelProvider } from "@omega/core";

export async function main(model: ModelProvider = echoModel()) {
  const app = createOmega({
    providers: [model],
    agents: [agent({ name: "Echo desk", instructions: "Repeat the request.", model: model.id })]
  });

  const smoke = await app.evaluate({ name: "Smoke check" }); // (1)

  const suite = await app.evaluate({
    name: "Order desk regressions", // (2)
    description: "Every answer names the order it is about.",
    metadata: { team: "support" }, // (3)
    cases: [
      { input: "Where is order A-100?", expectedOutputContains: "A-100" }, // (4)
      {
        id: "json-input",
        input: { orderId: "B-200" }, // (5)
        expectedOutputContains: ["B-200", "orderId"],
        tags: ["json"],
        metadata: { channel: "api" }
      },
      { id: "own-session", input: "Where is order C-300?", sessionId: "desk-7", userId: "ada" }, // (6)
    ]
  });
  return { smoke, suite };
}

if (process.argv[1] === import.meta.filename) await main();
