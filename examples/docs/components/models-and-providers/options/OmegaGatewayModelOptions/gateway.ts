// A Chat Completions provider configured from OMEGA_MODEL_* variables, so a deployment can point the
// same code at a different endpoint without a code change.
import { gatewayModel, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const model = gatewayModel({ env }); // (1)
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: model.id }, // (2)
    "What is the capital of Portugal?",
    { providers: [model] }
  );
}

if (process.argv[1] === import.meta.filename) await main();
