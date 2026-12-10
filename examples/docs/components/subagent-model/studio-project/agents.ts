import { agent, createAgentTool, createOmega, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { functionModel } from "@omega/core/testing";

// These providers answer locally and can handle repeated requests or parent overrides.
function reply({ agent: activeAgent, messages, tools }: ModelRequest): string | ModelResponse {
  if (activeAgent.id === "researcher") return "A waggle dance.";
  if (messages.some(({ role }) => role === "tool")) {
    return "Bees share locations with a waggle dance.";
  }
  const research = tools.find(({ name }) => name.startsWith("research"));
  if (!research) throw new Error("Expected a research tool.");
  return {
    content: "",
    toolCalls: [{
      id: "research-1",
      name: research.name,
      arguments: { question: "How do bees share locations?" }
    }]
  };
}

const parent = functionModel({ id: "mistral:mistral-large-latest", stream: true, respond: reply });
const chosen = functionModel({ id: "openai:gpt-4o-mini", stream: true, respond: reply });
const researcher = agent({
  id: "researcher", name: "Researcher", model: parent.id,
  instructions: "Answer the question briefly.", memory: false
});

function makeLead(id: string, name: string, providers: readonly ModelProvider[]) {
  const childApp = createOmega({ agents: [researcher], providers, autoTracing: false });
  const research = createAgentTool({
    app: childApp, agentId: "researcher",
    name: id === "lead" ? "research" : "research_missing", description: "Ask the researcher.",
    inputSchema: { type: "object", properties: { question: { type: "string" } },
      required: ["question"], additionalProperties: false },
    mapInput: ({ question }) => String(question),
    selectOutput: (output) => String(output.content)
  });
  return agent({
    id, name, model: parent.id, instructions: "Ask the researcher and report the answer.",
    tools: [research], memory: false
  });
}

export const lead = makeLead("lead", "Lead", [parent, chosen]);
export const leadMissing = makeLead("lead-missing", "Lead with a missing child provider", [parent]);
export const app = createOmega({ agents: [lead, leadMissing], providers: [parent, chosen], autoTracing: false });
