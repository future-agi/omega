import { fileURLToPath } from "node:url";
import {
  agent,
  chatCompletionsModel,
  createOmega,
  createShellSubagentProfile,
  createSubagentSessionTools,
  InMemoryTraceSink,
  SubagentSupervisor
} from "@omega/core";
import type { studioRuntimeHooks } from "@omega/studio";

// The reviewer reads its task on stdin and prints a verdict. Any program that does that will do.
const REVIEWER = "let t = ''; process.stdin.on('data', (c) => (t += c)); process.stdin.on('end', () => console.log('verdict: looks fine'));";
const root = fileURLToPath(new URL(".", import.meta.url)); // this project's folder

export const trace = new InMemoryTraceSink();
const supervisor = new SubagentSupervisor({ maxDepth: 3, maxConcurrent: 4 });
const reviewer = createShellSubagentProfile({ id: "reviewer", name: "Code reviewer", command: "node", args: ["-e", REVIEWER] });

export const lead = agent({
  id: "lead",
  name: "Lead",
  instructions: "Hand each diff to the reviewer, then report its verdict.",
  model: "my-model", // the id of the provider registered below
  sandbox: { mode: "local", root, inheritEnv: false }, // where the reviewer runs
  tools: createSubagentSessionTools({ supervisor, trace, profiles: [reviewer] })
});

// A factory: Studio calls it with its hooks, so a spawn call asks for approval in the chat.
export const app = (studio: ReturnType<typeof studioRuntimeHooks>) => createOmega({
  ...studio,
  agents: [lead],
  providers: [chatCompletionsModel({ id: "my-model", baseUrl: "https://llm.example.com/v1", model: "my-model-name" })],
  trace
});
