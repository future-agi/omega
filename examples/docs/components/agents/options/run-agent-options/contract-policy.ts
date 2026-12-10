// RunAgentOptions: `contractPolicy`. A release policy checked before the first model call. The
// built-in "release" policy refuses an agent with no sandbox, so the run fails without calling the
// model.
import { resolveAgentContractPolicy, runAgent } from "@omega/core";

export async function main() {
  const support = {
    name: "Support",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini"
  };
  return runAgent(support, "Where is order A-1042?", {
    contractPolicy: resolveAgentContractPolicy("release") // (1)
  });
}

if (process.argv[1] === import.meta.filename) await main();
