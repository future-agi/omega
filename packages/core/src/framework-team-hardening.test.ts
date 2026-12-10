import { describe, expect, it } from "vitest";
import { agent, createOmega, defineTeam, tool, type ModelProvider, type ModelRequest } from "./index.js";

/**
 * defineTeam under adversarial input: an agent that throws mid-team, an empty or malformed team, agents whose
 * tools share a name, an abort mid-run, and answers or names that look like template placeholders.
 */

function lastUserText(request: ModelRequest): string {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
}

describe("defineTeam hardening", () => {
  it("an agent that throws mid-team fails the run: later agents never run and the output is not a success", async () => {
    const ran: string[] = [];
    const model: ModelProvider = {
      id: "team-throws",
      supports: ["text"],
      async generate(request) {
        ran.push(request.agent.id);
        if (request.agent.id === "middle") throw new Error("middle agent exploded");
        return { content: `${request.agent.id} answered` };
      }
    };
    const team = defineTeam({
      name: "Three",
      agents: ["first", "middle", "last"].map((id) => agent({ id, name: id, instructions: "x", model: model.id, memory: false }))
    });
    const output = await createOmega({ providers: [model] }).runWorkflow(team, "go");
    expect(output.status).toBe("failed");
    expect(JSON.stringify(output)).toContain("middle agent exploded");
    expect(ran).toEqual(["first", "middle"]);
  });

  it("refuses an empty team and every handoff value outside the three modes", () => {
    expect(() => defineTeam({ name: "Empty", agents: [] })).toThrow(/at least one agent/);
    const one = [agent({ name: "A", instructions: "x" })];
    for (const handoff of ["", "PREVIOUS", "transcript ", 3, {}] as unknown[]) {
      expect(() => defineTeam({ name: "Bad", handoff: handoff as never, agents: one })).toThrow(/handoff must be one of: previous, input-and-previous, transcript/);
    }
    expect(defineTeam({ name: "Default", handoff: undefined, agents: one }).nodes.find((n) => n.kind === "agent")?.config).not.toHaveProperty("inputFrom");
  });

  it("an unset handoff builds the same graph as input-and-previous, and previous is the opt-out", () => {
    const two = [agent({ id: "a", name: "A", instructions: "x" }), agent({ id: "b", name: "B", instructions: "x" })];
    const unset = defineTeam({ name: "T", agents: two });
    expect(unset.nodes).toEqual(defineTeam({ name: "T", handoff: "input-and-previous", agents: two }).nodes);
    const previous = defineTeam({ name: "T", handoff: "previous", agents: two });
    expect(previous.nodes.find((n) => n.id === "agent_2_b")?.config).toHaveProperty("inputFrom", "nodes.agent_1_a.content");
    expect(unset.nodes.find((n) => n.id === "agent_2_b")?.config).not.toHaveProperty("inputFrom");
  });

  it("two agents whose tools share a name are refused before any tool runs, naming the tool", async () => {
    const calls: string[] = [];
    const lookupFor = (who: string) =>
      tool({ name: "lookup", description: "Look it up.", inputSchema: { q: "string" }, execute: () => { calls.push(who); return { by: who }; } });
    const model: ModelProvider = {
      id: "team-clash",
      supports: ["text"],
      async generate(request) {
        const results = request.messages.filter((m) => m.role === "tool");
        if (results.length > 0) return { content: `${request.agent.id} got ${JSON.stringify(results.at(-1)!.content)}` };
        return { content: "", toolCalls: [{ id: `c-${request.agent.id}`, name: "lookup", arguments: { q: request.agent.id } }] };
      }
    };
    const team = defineTeam({
      name: "Clash",
      agents: [
        agent({ id: "alpha", name: "Alpha", instructions: "x", model: model.id, tools: [lookupFor("alpha")], memory: false }),
        agent({ id: "beta", name: "Beta", instructions: "x", model: model.id, tools: [lookupFor("beta")], memory: false })
      ]
    });
    // One run cannot hold two different tools under one name: the clash is refused before any tool runs, with a
    // message that names the tool, rather than running alpha's code for beta.
    await expect(createOmega({ providers: [model] }).runWorkflow(team, "go")).rejects.toThrow(
      "Tool already registered: lookup (two different tools with this name are in one workflow run; rename one of them)"
    );
    expect(calls).toEqual([]);
  });

  it("an abort mid-run stops the team: the agent after the abort never calls the model", async () => {
    const controller = new AbortController();
    const ran: string[] = [];
    const model: ModelProvider = {
      id: "team-abort",
      supports: ["text"],
      async generate(request) {
        ran.push(request.agent.id);
        if (request.agent.id === "first") controller.abort(new Error("caller stopped the team"));
        return { content: `${request.agent.id} answered` };
      }
    };
    const team = defineTeam({
      name: "Abort",
      agents: ["first", "second", "third"].map((id) => agent({ id, name: id, instructions: "x", model: model.id, memory: false }))
    });
    const output = await createOmega({ providers: [model] }).runWorkflow(team, "go", { signal: controller.signal });
    expect(ran).toEqual(["first"]);
    expect(output.status).toBe("failed");
  });

  it("an answer that looks like a placeholder is passed on as text, not expanded", async () => {
    const seen = new Map<string, string>();
    const model: ModelProvider = {
      id: "team-template",
      supports: ["text"],
      async generate(request) {
        seen.set(request.agent.id, lastUserText(request));
        return { content: request.agent.id === "drafter" ? "draft says {{input}} and {{nodes.agent_1_drafter.content}}" : "ok" };
      }
    };
    const team = defineTeam({
      name: "Template",
      handoff: "input-and-previous",
      agents: [
        agent({ id: "drafter", name: "Drafter {{input}}", instructions: "x", model: model.id, memory: false }),
        agent({ id: "reviewer", name: "Reviewer", instructions: "x", model: model.id, memory: false })
      ]
    });
    await createOmega({ providers: [model] }).runWorkflow(team, "SECRET-INPUT");
    expect(seen.get("reviewer")).toBe(
      "Original request:\nSECRET-INPUT\n\nDrafter input answered:\ndraft says {{input}} and {{nodes.agent_1_drafter.content}}"
    );
  });

  it("two agents that share an id keep their own instructions", async () => {
    const seen: string[] = [];
    const model: ModelProvider = {
      id: "team-dup",
      supports: ["text"],
      async generate(request) {
        const system = request.messages.find((m) => m.role === "system");
        seen.push(String(system?.content ?? request.agent.instructions));
        return { content: "ok" };
      }
    };
    const team = defineTeam({
      name: "Dup",
      agents: [
        agent({ id: "writer", name: "Writer A", instructions: "INSTRUCTIONS-A", model: model.id, memory: false }),
        agent({ id: "writer", name: "Writer B", instructions: "INSTRUCTIONS-B", model: model.id, memory: false })
      ]
    });
    expect(new Set(team.nodes.filter((n) => n.kind === "agent").map((n) => n.id)).size).toBe(2);
    await createOmega({ providers: [model] }).runWorkflow(team, "go");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("INSTRUCTIONS-A");
    expect(seen[1]).toContain("INSTRUCTIONS-B");
  });

  it("a copy of the team (JSON round trip) still runs its agents from the graph, without their tool code", async () => {
    const model: ModelProvider = { id: "team-copy", supports: ["text"], async generate(request) { return { content: `${request.agent.id} ok` }; } };
    const team = defineTeam({ name: "Copy", agents: [agent({ id: "solo", name: "Solo", instructions: "x", model: model.id, memory: false })] });
    const copy = JSON.parse(JSON.stringify(team)) as typeof team;
    const output = await createOmega({ providers: [model] }).runWorkflow(copy, "go");
    expect(output.status).toBe("succeeded");
    expect(JSON.stringify(output)).toContain("solo ok");
  });
});
