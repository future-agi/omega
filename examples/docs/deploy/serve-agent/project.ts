import { agent, createOmega, InMemoryTraceSink } from "@omega/core";

export const helper = agent({
  id: "helper",
  name: "Helper",
  instructions: "Answer the user's question.",
  model: "echo"
});
// Studio needs the app export to execute an agent entry, not just display it.
export const app = createOmega({ agents: [helper], trace: new InMemoryTraceSink() });
