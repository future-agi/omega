import {
  agent, agentStep, createAgentTool, createOmega, defineWorkflow, InMemoryWorkflowRunStore
} from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { startStudioServer } from "@omega/studio";
import type { StudioRunView } from "@omega/studio-protocol";

export async function main({ registerChildModel = true } = {}) {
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
    // The child app must register the model selected in the request.
    providers: registerChildModel ? [defaultModel, cheapModel] : [defaultModel],
    agents: [researcher], autoTracing: false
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
    providers: [leadModel, cheapModel], agents: [lead], autoTracing: false
  });

  // Serve the app's one-step workflow in-process.
  const definition = defineWorkflow({ id: "lead", name: "Lead", steps: [agentStep("lead", lead)] });
  const server = await startStudioServer({
    fixture: { app, workflow: definition.workflow, definition },
    store: new InMemoryWorkflowRunStore()
  });
  try {
    const response = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        entry: "lead",
        input: "Find out how bees share locations.",
        subagentModelPolicy: { mode: "fixed" },
        subagentModelId: cheapModel.id
      })
    });
    if (!response.ok) throw new Error(`Run request failed: ${await response.text()}`);
    const record = await response.json() as StudioRunView;
    // HTTP 200 can carry a failed run. The model choice does not report its outcome.
    if (record.status !== "succeeded") {
      const failure = record.steps.find((step) => step.status === "failed" && step.error)?.error;
      throw new Error(failure ? `Run failed: ${failure}` : `Run ended with status: ${record.status}.`);
    }
    console.log(record.subagentModel);
    return { record, leadModel, cheapModel, defaultModel };
  } finally {
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
