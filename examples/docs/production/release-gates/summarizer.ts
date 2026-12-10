// The agent the release-gates SDK examples release: one read-only tool and a local sandbox with a
// root, so its contract is `ready` rather than `degraded`.
import {
  ProviderRegistry,
  ToolRegistry,
  agent,
  createAgentContract,
  echoModel,
  tool
} from "@omega/core";

export const lookupTicket = tool({
  name: "lookup_ticket",
  description: "Read a support ticket by id.",
  inputSchema: { id: "string" },
  annotations: { readOnly: true },
  execute: ({ id }: { id: string }) => ({ id, text: "Login fails with a 500." })
});

export const summarizer = agent({
  name: "Summarizer",
  instructions: "Summarize the ticket.",
  model: "echo",
  tools: [lookupTicket],
  sandbox: { mode: "local", root: ".omega/workspace", network: "none" }
});

/** The agent's contract, resolved against the echo model and its one tool. */
export function summarizerContract(generatedAt?: string) {
  return createAgentContract(summarizer.spec, {
    providers: new ProviderRegistry().register(echoModel()),
    tools: new ToolRegistry().register(lookupTicket),
    ...(generatedAt !== undefined ? { generatedAt } : {})
  });
}
