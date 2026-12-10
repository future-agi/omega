// Agent server fixture entry `advise`: input -> advisor (agent with memory) -> final.
//
// The model is a function model from @omega/core/testing: deterministic, keyless, it never leaves the machine.
// It answers with the system prompt it was given, so a run through `omega serve` shows which memory records the
// advisor recalled: its own search (topK 1), or the records a promoted context repair policy pins. The app
// passes no `contextRepairPolicies`: `omega serve --context-repair-policy-record-store` supplies them.
import { agent, agentStep, createOmega, defineWorkflow, FileMemoryStore, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const MODEL_ID = "serve-repair-policy-advisor";

const model = functionModel({
  id: MODEL_ID,
  respond: (request) => {
    const system = request.messages.find((message) => message.role === "system");
    return typeof system?.content === "string" ? system.content : JSON.stringify(system?.content ?? "");
  }
});

export const advisor = agent({
  id: "advisor",
  name: "Advisor",
  model: MODEL_ID,
  instructions: "Answer from memory.",
  tools: [],
  memory: { enabled: true, scopes: ["agent"], topK: 1 }
});

export const workflow = defineWorkflow({
  id: "advise",
  name: "Advise",
  steps: [inputStep("input"), agentStep("advisor", advisor), outputStep("final")]
});

const memoryFile = process.env.SERVE_FIXTURE_MEMORY;
if (memoryFile === undefined) throw new Error("SERVE_FIXTURE_MEMORY must name the fixture's memory file");

export const app = createOmega({ providers: [model], memory: new FileMemoryStore(memoryFile), trace: new InMemoryTraceSink() });
