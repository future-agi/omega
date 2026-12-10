/**
 * Guards for nested model-stream forwarding: no forward without a consumer, no leak through a run without a sink,
 * a throwing listener never fails the child, and a real named-team member run streams with the member namespace.
 */
import { describe, expect, it } from "vitest";
import {
  agent, agentStep, createAgentTool, createMockDecompositionProvider, createOmega, currentModelStreamForward, defineWorkflow,
  InMemoryTraceSink, inputStep, outputStep, runAgent, runNamedTeam, tool, withModelStreamForward,
  type AgentSpec, type JsonObject, type ModelStreamEvent, type NamedTeamMemberInput, type RuntimeModelStreamEventHandler
} from "./index.js";
import { namedTeamTools } from "./named-team-tools.js";
import { InMemoryNamedTeamStore } from "./named-team-store.js";
import { scriptedModel } from "./testing/scripted-model.js";

const inputSchema: JsonObject = { type: "object", properties: { question: { type: "string" } }, required: ["question"], additionalProperties: false };
const callTool = (id: string, name: string, args: JsonObject = { question: "q" }) => ({ toolCalls: [{ id, name, arguments: args }] });
const deltaText = (event: ModelStreamEvent): string => event.kind === "model.stream.delta" ? String(event.content ?? "") : "";

function childTool(words: string) {
  const child = scriptedModel({ id: "child-model", stream: true, turns: [words] });
  return createAgentTool({
    name: "ask_child", description: "Ask the child.",
    agent: agent({ id: "child", name: "Child", model: child.id, instructions: "Answer.", tools: [], memory: false }),
    options: { providers: [child], autoTracing: false },
    inputSchema, mapInput: (input) => String(input.question), selectOutput: (output) => ({ answer: String(output.content) })
  });
}

describe("a workflow agent step's nested forward", () => {
  async function observe(withListener: boolean): Promise<boolean[]> {
    const seen: boolean[] = [];
    const peek = tool({ name: "peek", description: "Reads the ambient forward.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: () => { seen.push(currentModelStreamForward() !== undefined); return "ok"; } });
    const provider = scriptedModel({ id: "peek-model", stream: true, turns: [callTool("call-p", "peek", {}), "done"] });
    const worker: AgentSpec = { id: "worker", name: "Worker", instructions: "Call.", model: provider.id, tools: ["peek"], sandbox: { mode: "none" }, learning: { mode: "off" } };
    const app = createOmega({ providers: [provider], agents: [worker], tools: [peek], trace: new InMemoryTraceSink() });
    const wf = defineWorkflow({ name: "Peek", steps: [inputStep("input"), agentStep("work", worker), outputStep("output")] });
    await app.runWorkflow(wf, "go", withListener ? { onEvent: () => undefined } : {});
    return seen;
  }

  it("gives a tool no forward when the workflow has no onEvent", async () => {
    expect(await observe(false)).toEqual([false]);
  });

  it("gives a tool a forward when the workflow has an onEvent", async () => {
    expect(await observe(true)).toEqual([true]);
  });
});

describe("the ambient forward", () => {
  it("does not reach the children of a run that has no sink", async () => {
    const heard: Array<readonly string[] | undefined> = [];
    const onModelStreamEvent: RuntimeModelStreamEventHandler = (_event, context) => { heard.push(context.ns); };
    const bModel = scriptedModel({ id: "b-model", stream: true, turns: [callTool("call-b", "ask_child"), "b done"] });
    const runB = tool({
      name: "run_b", description: "Runs agent B, which has no listener.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => String((await runAgent({ name: "B", model: bModel.id, instructions: "Call.", tools: [childTool("c one two")] }, "go", { providers: [bModel], autoTracing: false })).content)
    });
    const parent = scriptedModel({ id: "a-model", stream: true, turns: [callTool("call-a", "run_b", {}), "a done"] });
    const output = await runAgent({ name: "A", model: parent.id, instructions: "Call.", tools: [runB] }, "go", { providers: [parent], autoTracing: false, run: { onModelStreamEvent } });
    expect(String(output.content)).toBe("a done");
    expect(heard.length).toBeGreaterThan(0);
    expect(heard.every((ns) => ns === undefined)).toBe(true);
  });

  it("is cleared inside withModelStreamForward(undefined)", () => {
    const seen: boolean[] = [];
    withModelStreamForward(() => undefined, () => withModelStreamForward(undefined, () => { seen.push(currentModelStreamForward() !== undefined); }));
    expect(seen).toEqual([false]);
  });

  for (const mode of ["sync", "async"] as const) {
    it(`a ${mode} listener that throws on forwarded events does not fail the agent-as-tool call`, async () => {
      const parent = scriptedModel({ id: "parent-model", stream: true, turns: [callTool("call-7", "ask_child"), "parent done"] });
      let thrown = 0;
      const onModelStreamEvent: RuntimeModelStreamEventHandler = (_event, context) => {
        if (context.ns === undefined) return;
        thrown += 1;
        if (mode === "sync") throw new Error("listener broke");
        return Promise.reject(new Error("listener broke"));
      };
      const output = await runAgent({ name: "Parent", model: parent.id, instructions: "Call.", tools: [childTool("alpha beta")] }, "go", { providers: [parent], autoTracing: false, run: { onModelStreamEvent } });
      expect(thrown).toBeGreaterThan(0);
      expect(String(output.content)).toBe("parent done");
      expect(output.toolResults[0]?.ok).toBe(true);
      expect(JSON.stringify(output.toolResults[0])).toContain("alpha beta");
    });
  }
});

describe("named team members with a real model run", () => {
  const MEMBERS = [{ id: "ana", name: "Ana", capabilities: "plan explore evidence" }, { id: "cy", name: "Cy", capabilities: "implement write build" }];
  const PLAN = [
    { id: "s1", objective: "Plan the work", role: "explore", dependsOn: [] as string[], successCriterion: "plan" },
    { id: "s2", objective: "Write the answer", role: "implement", dependsOn: [] as string[], successCriterion: "answer" }
  ];
  const ROLES = [{ name: "planner", description: "plan explore evidence", required: true }, { name: "writer", description: "implement write build", required: true }];
  const executeMember = async (memberId: string, input: NamedTeamMemberInput): Promise<string> => {
    const provider = scriptedModel({ id: `member-${memberId}`, stream: true, turns: [`words from ${memberId}`] });
    const output = await runAgent({ name: memberId, model: provider.id, instructions: "Answer.", tools: [] }, input.objective, {
      providers: [provider], autoTracing: false, ...(input.onModelStreamEvent !== undefined ? { run: { onModelStreamEvent: input.onModelStreamEvent } } : {})
    });
    return String(output.content);
  };
  const planner = { decompositionProvider: createMockDecompositionProvider(PLAN), roles: ROLES };

  it("the team listener hears a member run's own tokens tagged [member:<id>]", async () => {
    const heard: Array<{ text: string; ns: readonly string[]; turn: number }> = [];
    const result = await runNamedTeam("t", "Ship it", {
      loadTeam: async () => ({ id: "t", name: "T", revision: "1", members: MEMBERS }), planner, executeMember,
      onModelStreamEvent: (event, context) => { const text = deltaText(event); if (text !== "") heard.push({ text, ns: context.ns, turn: context.turn }); }
    });
    expect(result.status).toBe("completed");
    expect(heard.length).toBeGreaterThan(0);
    for (const h of heard) {
      expect(h.ns).toHaveLength(1);
      expect(h.ns[0]).toMatch(/^member:(ana|cy)$/u);
    }
    for (const id of new Set(heard.map((h) => h.ns[0]!.slice("member:".length)))) {
      expect(heard.filter((h) => h.ns[0] === `member:${id}`).map((h) => h.text).join("")).toMatch(new RegExp(`^(words from ${id})+$`, "u"));
    }
  });

  it("a listener that throws does not fail the team run", async () => {
    const result = await runNamedTeam("t", "Ship it", {
      loadTeam: async () => ({ id: "t", name: "T", revision: "1", members: MEMBERS }), planner, executeMember,
      onModelStreamEvent: () => { throw new Error("listener broke"); }
    });
    expect(result.status).toBe("completed");
  });

  it("the run tool inside a parent agent reaches the parent's listener tagged [tool:<callId>, member:<id>]", async () => {
    const store = new InMemoryNamedTeamStore();
    const scope = { orgId: "o", workspaceId: "w" };
    await store.create(scope, { id: "team-a", name: "Team A", members: MEMBERS });
    const tools = namedTeamTools({ store, scope, members: MEMBERS, run: { executeMember, planner } });
    const parent = scriptedModel({ id: "parent-model", stream: true, turns: [callTool("call-t", "team_run", { id: "team-a", task: "Ship it" }), "parent done"] });
    const heard: Array<readonly string[]> = [];
    const output = await runAgent({ name: "Parent", model: parent.id, instructions: "Call.", tools }, "go", {
      providers: [parent], autoTracing: false, approveTool: () => ({ approved: true }),
      run: { onModelStreamEvent: (event, context) => { if (context.ns !== undefined && deltaText(event) !== "") heard.push(context.ns); } }
    });
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(heard.length).toBeGreaterThan(0);
    for (const ns of heard) {
      expect(ns).toHaveLength(2);
      expect(ns[0]).toBe("tool:call-t");
      expect(ns[1]).toMatch(/^member:(ana|cy)$/u);
    }
  });
});
