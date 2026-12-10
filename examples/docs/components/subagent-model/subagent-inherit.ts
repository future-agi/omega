import { agent, createAgentTool, createOmega } from "@omega/core";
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
  const defaultModel = scriptedModel({
    id: "google:gemini-3.5-flash", turns: ["A dance that encodes direction and distance."]
  });
  const inheritedModel = scriptedModel({ id: leadModel.id, turns: ["A waggle dance."] });
  const researcher = agent({
    id: "researcher", name: "Researcher", model: defaultModel.id,
    instructions: "Answer the research question in one short sentence.", memory: false
  });
  const childApp = createOmega({
    // Under inherit, the child app must register the parent's model.
    providers: [defaultModel, inheritedModel], agents: [researcher], autoTracing: false
  });
  const research = createAgentTool({
    app: childApp, agentId: "researcher", name: "research",
    description: "Ask the researcher a question.",
    inputSchema: { type: "object", properties: { question: { type: "string" } },
      required: ["question"], additionalProperties: false },
    mapInput: ({ question }) => String(question),
    selectOutput: (output) => ({
      answer: String(output.content), model: output.modelSelection?.effective ?? defaultModel.id
    })
  });
  const lead = agent({
    id: "lead", name: "Lead", model: leadModel.id, tools: [research], memory: false,
    instructions: "Use the research tool and summarize its answer."
  });
  const app = createOmega({ providers: [leadModel], agents: [lead], autoTracing: false });

  const output = await app.run("lead", "Find out how bees share locations.", {
    subagentModelPolicy: { mode: "inherit" }
  });
  console.log(output.subagentModel);
  console.log(output.toolResults[0]?.content);
  return { output, leadModel, inheritedModel, defaultModel };
}

if (process.argv[1] === import.meta.filename) await main();
