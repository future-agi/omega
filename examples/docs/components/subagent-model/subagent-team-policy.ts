import {
  agent, agentStep, createAgentTool, createOmega, defineWorkflow, InMemoryWorkflowRunStore
} from "@omega/core";
import type { AgentGoalTaskInput } from "@omega/core/harness-os-managed-agents";
import { scriptedModel } from "@omega/core/testing";
import { startStudioServer } from "@omega/studio";
import type { StudioRunView } from "@omega/studio-protocol";

// Register this same provider/model ID on each surface that accepts this policy.
const approvedModelId = "scripted/researcher";
const teamPolicy = { mode: "allowed-list", modelIds: [approvedModelId] } as const;

function withTeamAllowList<T extends object>(request: T) {
  return { ...request, subagentModelPolicy: teamPolicy, subagentModelId: approvedModelId };
}

export async function main() {
  const researchTurn = { toolCalls: [{
    id: "r1", name: "research", arguments: { question: "How do bees share locations?" }
  }] };
  const leadAnswer = "Bees share locations with a waggle dance.";
  const leadModel = scriptedModel({
    id: "mistral:mistral-large-latest",
    turns: [researchTurn, leadAnswer, researchTurn, leadAnswer, researchTurn, leadAnswer]
  });
  const cheapModel = scriptedModel({ id: approvedModelId, turns: ["A waggle dance.", "A waggle dance."] });
  const defaultModel = scriptedModel({
    id: "google:gemini-3.5-flash", turns: ["A dance that encodes direction and distance."]
  });
  const researcher = agent({
    id: "researcher", name: "Researcher", model: defaultModel.id,
    instructions: "Answer the research question in one short sentence.", memory: false
  });
  const childApp = createOmega({
    // The child app must register the model selected in the request.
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
    providers: [leadModel, cheapModel], agents: [lead], autoTracing: false
  });

  const runSdk = (input: string) => app.run("lead", input, withTeamAllowList({}));
  const buildManagedInput = (goal: string): AgentGoalTaskInput =>
    withTeamAllowList({ kind: "agent-goal" as const, goal });

  // Serve the app's one-step workflow in-process.
  const definition = defineWorkflow({ id: "lead", name: "Lead", steps: [agentStep("lead", lead)] });
  const server = await startStudioServer({
    fixture: { app, workflow: definition.workflow, definition },
    store: new InMemoryWorkflowRunStore()
  });
  const postRun = async (url: string, token: string, input: string) => {
    const response = await fetch(`${url}/studio/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(withTeamAllowList({ entry: "lead", input }))
    });
    if (!response.ok) throw new Error(`Run request failed: ${await response.text()}`);
    const record = await response.json() as StudioRunView;
    // HTTP 200 can carry a failed run. The model choice does not report its outcome.
    if (record.status !== "succeeded") {
      const failure = record.steps.find((step) => step.status === "failed" && step.error)?.error;
      throw new Error(failure ? `Run failed: ${failure}` : `Run ended with status: ${record.status}.`);
    }
    return record;
  };
  try {
    const input = "Find out how bees share locations.";
    const sdk = await runSdk(input);
    const record = await postRun(server.url, server.token, input);
    const managedInput = buildManagedInput(input);
    const unwrapped = await app.run("lead", input); // Bypasses the helper.
    console.log("SDK", JSON.stringify(sdk.subagentModel));
    console.log("HTTP", JSON.stringify(record.subagentModel));
    console.log("Managed input", JSON.stringify(managedInput));
    console.log("Unwrapped SDK", JSON.stringify({
      subagentModel: unwrapped.subagentModel ?? null,
      childAnswer: unwrapped.toolResults[0]?.content
    }));
    return { sdk, record, managedInput, unwrapped, leadModel, cheapModel, defaultModel };
  } finally {
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
