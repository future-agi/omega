import { agent, createOmega, InMemoryTraceSink } from "@omega/core";

export const support = agent({
  id: "support",
  name: "Support",
  instructions: "Answer questions about orders in one or two sentences.",
  model: "echo"
});
// Studio needs the app export to run an agent entry, not only to show it.
export const app = createOmega({ agents: [support], trace: new InMemoryTraceSink() });
