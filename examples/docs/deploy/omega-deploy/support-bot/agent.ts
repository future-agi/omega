import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
import type { studioRuntimeHooks } from "@omega/studio";

export const support = agent({
  id: "support",
  name: "Support",
  instructions: "Answer questions about orders in one or two sentences.",
  model: "echo"
});
// Studio needs the app export to run an agent entry. As a function it gets Studio's hooks: a tool that needs a yes then asks you.
export const app = (studio: ReturnType<typeof studioRuntimeHooks>) =>
  createOmega({ ...studio, agents: [support], trace: new InMemoryTraceSink() });
