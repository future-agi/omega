import { agent, createAgentTool, createOmega, OmegaSubagentModelError } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

export async function main() {
  const leadModel = scriptedModel({
    id: "mistral:mistral-large-latest",
    turns: [
      { toolCalls: [{
        id: "r1", name: "research", arguments: { question: "How do bees share locations?" }
      }] },
      "Bees share locations with a waggle dance."
    ]
  });
  const cheapModel = scriptedModel({ id: "openai:gpt-4o-mini", turns: ["A waggle dance."] });
  const defaultModel = scriptedModel({
    id: "google:gemini-3.5-flash", turns: ["A dance that encodes direction and distance."]
  });
  const researcher = agent({
    id: "researcher", name: "Researcher", model: defaultModel.id,
    instructions: "Answer the research question in one short sentence.", memory: false
  });
  const childApp = createOmega({
    providers: [defaultModel, cheapModel], agents: [researcher], autoTracing: false
  });
  const research = createAgentTool({
    app: childApp, agentId: "researcher", name: "research",
    description: "Ask the researcher a question.",
    inputSchema: { type: "object", properties: { question: { type: "string" } },
      required: ["question"], additionalProperties: false },
    mapInput: ({ question }) => String(question),
    selectOutput: (output) => String(output.content)
  });
  const lead = agent({
    id: "lead", name: "Lead", model: leadModel.id, tools: [research], memory: false,
    instructions: "Use the research tool and summarize its answer."
  });
  const app = createOmega({
    providers: [leadModel, cheapModel, defaultModel], agents: [lead], autoTracing: false
  });

  const input = "Find out how bees share locations.";
  const policy = { mode: "allowed-list", modelIds: [cheapModel.id] } as const;
  const refusal = await app.run("lead", input, {
    subagentModelPolicy: policy,
    subagentModelId: defaultModel.id // Registered, but not listed.
  }).catch((error: unknown) => {
    if (error instanceof OmegaSubagentModelError && error.code === "subagent_model_not_allowed") {
      return error;
    }
    throw error;
  });
  if (!(refusal instanceof OmegaSubagentModelError)) throw new Error("Expected a model refusal.");
  const callsAfterRefusal = leadModel.calls + cheapModel.calls + defaultModel.calls;
  console.log(refusal.code, { modelCalls: callsAfterRefusal });

  const output = await app.run("lead", input, {
    subagentModelPolicy: policy, subagentModelId: cheapModel.id
  });
  console.log(output.subagentModel);
  return { refusal, callsAfterRefusal, output, leadModel, cheapModel, defaultModel };
}

if (process.argv[1] === import.meta.filename) await main();
