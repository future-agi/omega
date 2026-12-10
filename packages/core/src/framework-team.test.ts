import { describe, expect, it } from "vitest";
import { agent, createOmega, defineTeam, tool, type ModelProvider, type ModelRequest } from "./index.js";

function lastUserText(request: ModelRequest): string {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
}

// Each agent answers "<id> saw: <its user turn>", so the next agent's input is visible in the output.
function recordingModel(seen: Map<string, string>): ModelProvider {
  return {
    id: "team-recorder",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const text = lastUserText(request);
      seen.set(request.agent.id, text);
      return { content: `${request.agent.id} answered` };
    }
  };
}

describe("defineTeam", () => {
  it("carries its agents' tool code, so app.runWorkflow can call a tool the app never registered", async () => {
    const calls: string[] = [];
    const lookup = tool({
      name: "team_lookup",
      description: "Look up a fact.",
      inputSchema: { q: "string" },
      execute: ({ q }: { q: string }) => {
        calls.push(q);
        return { fact: `fact about ${q}` };
      }
    });
    const model: ModelProvider = {
      id: "team-tool-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.messages.some((message) => message.role === "tool")) return { content: "done" };
        return { content: "", toolCalls: [{ id: "c1", name: "team_lookup", arguments: { q: "omega" } }] };
      }
    };
    const researcher = agent({ id: "researcher", name: "Researcher", instructions: "Look it up.", model: model.id, tools: [lookup], memory: false });
    const team = defineTeam({ name: "Research team", agents: [researcher] });
    const app = createOmega({ providers: [model] });

    const output = await app.runWorkflow(team, "omega");
    expect(output.status).toBe("succeeded");
    expect(calls).toEqual(["omega"]);
    // The JSON shape is unchanged: tool code is not serialized into the graph.
    expect(JSON.stringify(team)).not.toContain("execute");
  });

  it("by default each later agent is given the original input and the previous answer", async () => {
    const seen = new Map<string, string>();
    const model = recordingModel(seen);
    const team = defineTeam({
      name: "Pair",
      agents: [
        agent({ id: "drafter", name: "Drafter", instructions: "Draft.", model: model.id, memory: false }),
        agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: model.id, memory: false })
      ]
    });
    await createOmega({ providers: [model] }).runWorkflow(team, "ship a small API");
    expect(seen.get("drafter")).toBe("ship a small API");
    expect(seen.get("reviewer")).toBe("Original request:\nship a small API\n\nDrafter answered:\ndrafter answered");
  });

  it("handoff 'previous' still gives each later agent only the previous answer", async () => {
    const seen = new Map<string, string>();
    const model = recordingModel(seen);
    const team = defineTeam({
      name: "Pair",
      handoff: "previous",
      agents: [
        agent({ id: "drafter", name: "Drafter", instructions: "Draft.", model: model.id, memory: false }),
        agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: model.id, memory: false })
      ]
    });
    await createOmega({ providers: [model] }).runWorkflow(team, "ship a small API");
    expect(seen.get("reviewer")).toBe("drafter answered");
  });

  it("handoff 'input-and-previous' gives each later agent the original input and the previous answer", async () => {
    const seen = new Map<string, string>();
    const model = recordingModel(seen);
    const team = defineTeam({
      name: "Pair",
      handoff: "input-and-previous",
      agents: [
        agent({ id: "drafter", name: "Drafter", instructions: "Draft.", model: model.id, memory: false }),
        agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: model.id, memory: false }),
        agent({ id: "editor", name: "Editor", instructions: "Edit.", model: model.id, memory: false })
      ]
    });
    await createOmega({ providers: [model] }).runWorkflow(team, "ship a small API");
    expect(seen.get("reviewer")).toBe("Original request:\nship a small API\n\nDrafter answered:\ndrafter answered");
    expect(seen.get("editor")).toBe("Original request:\nship a small API\n\nReviewer answered:\nreviewer answered");
  });

  it("handoff 'transcript' gives each later agent the input and every earlier answer", async () => {
    const seen = new Map<string, string>();
    const model = recordingModel(seen);
    const team = defineTeam({
      name: "Trio",
      handoff: "transcript",
      agents: [
        agent({ id: "drafter", name: "Drafter", instructions: "Draft.", model: model.id, memory: false }),
        agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: model.id, memory: false }),
        agent({ id: "editor", name: "Editor", instructions: "Edit.", model: model.id, memory: false })
      ]
    });
    await createOmega({ providers: [model] }).runWorkflow(team, "ship a small API");
    expect(seen.get("editor")).toBe(
      "Original request:\nship a small API\n\nDrafter answered:\ndrafter answered\n\nReviewer answered:\nreviewer answered"
    );
  });

  it("rejects an unknown handoff mode", () => {
    expect(() =>
      defineTeam({ name: "Bad", handoff: "everything" as never, agents: [agent({ name: "A", instructions: "x" })] })
    ).toThrow(/handoff must be one of/);
  });
});
