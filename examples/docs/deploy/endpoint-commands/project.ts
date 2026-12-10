import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
export const greet = agent({ id: "greet", name: "greet", instructions: "Echo the input.", model: "echo" });
export const app = createOmega({ agents: [greet], trace: new InMemoryTraceSink() });
