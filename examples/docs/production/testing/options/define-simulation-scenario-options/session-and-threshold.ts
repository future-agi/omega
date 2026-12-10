// DefineSimulationScenarioOptions: identity, threshold and metadata. The echo model answers
// "Echo: <input>", so what each judge reads is known in advance.
import {
  agent,
  createOmega,
  echoModel,
  type DefineSimulationScenarioOptions,
  type ModelProvider
} from "@omega/core";

export async function main(model: ModelProvider = echoModel()) {
  const app = createOmega({
    providers: [model],
    agents: [agent({ name: "Echo desk", instructions: "Repeat the request.", model: model.id })]
  });

  const scenario: DefineSimulationScenarioOptions = {
    id: "refund-flow", // (1)
    description: "A customer asks for a refund, then for its timing.",
    sessionId: "desk-7", // (2)
    userId: "cust-42",
    workspaceId: "support",
    judges: [{ id: "names-order", kind: "output.contains", params: { text: "A-100" } }],
    metadata: { channel: "chat" }, // (3)
    turns: [
      { input: "Refund order A-100.", metadata: { step: 1 } }, // (4)
      {
        input: "When does the money for A-100 arrive?",
        judges: [
          { id: "polite", kind: "output.contains", params: { text: "please" }, required: false }
        ]
      }
    ]
  };
  const strict = await app.simulate(scenario);
  const lenient = await app.simulate({ ...scenario, passThreshold: 0.5 }); // (5)
  return { strict, lenient };
}

if (process.argv[1] === import.meta.filename) await main();
