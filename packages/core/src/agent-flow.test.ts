import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import * as workflowValues from "./workflow-scheduling.js";
import { functionModel } from "./testing/scripted-model.js";
import { defineTool } from "./tools.js";
import type { AgentSpec, JsonObject, ModelRequest } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput, type AgentWorkflowStepResult, type AgentWorkflowStreamEvent } from "./workflow.js";
import { FileWorkflowRunStore, workflowRunCheckpoint } from "./workflow-runs.js";

// Import within each test so the tests-only revision reports every missing-feature RED by name.
const load = () => import("./agent-flow.js");
const example = "Planner -> Tech, Market, Legal -> Writer";
const ids = ["Planner", "Tech", "Market", "Legal", "Writer"];
const specs = (model: string, names = ids): AgentSpec[] => names.map((id) => ({
  id, name: id, instructions: `Act as ${id}.`, model, tools: [], memory: { enabled: false, scopes: [] }
}));
const userContent = (request: ModelRequest) => request.messages.find((message) => message.role === "user")?.content;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// All providers below are deterministic fixtures: no network, keys, model quality claims or timers in replies.
describe("parseAgentFlow", () => {
  it("parses the Planner example into deeply frozen ordered steps", async () => {
    const { parseAgentFlow } = await load();
    const steps = parseAgentFlow(example);
    expect(steps).toEqual([
      { agentIds: ["Planner"] }, { agentIds: ["Tech", "Market", "Legal"] }, { agentIds: ["Writer"] }
    ]);
    expect(Object.isFrozen(steps)).toBe(true);
    for (const step of steps) {
      expect(Object.isFrozen(step)).toBe(true);
      expect(Object.isFrozen(step.agentIds)).toBe(true);
    }
  });

  it("ignores whitespace around names and operators", async () => {
    const { parseAgentFlow } = await load();
    expect(parseAgentFlow(" \n Planner\t->Tech ,\n Market, Legal -> Writer  ")).toEqual(parseAgentFlow(example));
    expect(parseAgentFlow("worker-1 -> team.tech, legal:v2, writer_3")).toEqual([
      { agentIds: ["worker-1"] }, { agentIds: ["team.tech", "legal:v2", "writer_3"] }
    ]);
  });

  it.each([
    ["", "empty_flow"], [" \t\n", "empty_flow"],
    ["-> Planner", "empty_step"], ["Planner ->", "empty_step"],
    ["Planner -> -> Writer", "empty_step"], ["Tech,,Legal", "empty_step"],
    ["Planner,", "empty_step"], [",Planner", "empty_step"],
    ["Tech, Tech", "duplicate_agent"],
    ["Planner => Writer", "invalid_characters"], ["Tech/Legal", "invalid_characters"],
    ["Tech Legal", "invalid_characters"], ["Planner -> Writer()", "invalid_characters"]
  ])("rejects %j with typed code %s", async (text, code) => {
    const { parseAgentFlow, OmegaAgentFlowError } = await load();
    expect(() => parseAgentFlow(text)).toThrow(OmegaAgentFlowError);
    expect(() => parseAgentFlow(text)).toThrow(expect.objectContaining({ code }));
  });

  it("allows the same agent in different steps", async () => {
    const { parseAgentFlow } = await load();
    expect(parseAgentFlow("Planner -> Writer -> Planner")).toEqual([
      { agentIds: ["Planner"] }, { agentIds: ["Writer"] }, { agentIds: ["Planner"] }
    ]);
  });

  it("exports the compiler and typed error from the package root", async () => {
    const direct = await load();
    const root = await import("./index.js");
    expect(root.parseAgentFlow).toBe(direct.parseAgentFlow);
    expect(root.createAgentFlow).toBe(direct.createAgentFlow);
    expect(root.OmegaAgentFlowError).toBe(direct.OmegaAgentFlowError);
  }, 60_000); // imports the whole built @omega/core entry: slow on a loaded host
});

describe("createAgentFlow on the durable workflow engine", () => {
  it("rejects unknown agent ids before dispatch, including on rearrange", async () => {
    const { createAgentFlow, OmegaAgentFlowError } = await load();
    const model = functionModel({ respond: () => "unused" });
    const app = createOmega({ agents: specs(model.id), providers: [model] });
    expect(() => createAgentFlow({ flow: "Planner -> Missing", app })).toThrow(OmegaAgentFlowError);
    expect(() => createAgentFlow({ flow: "Planner -> Missing", app }))
      .toThrow(expect.objectContaining({ code: "unknown_agent", agentId: "Missing", stepIndex: 1 }));
    const flow = createAgentFlow({ flow: example, app });
    const workflow = flow.workflow;
    expect(() => flow.rearrange("Missing")).toThrow(expect.objectContaining({ code: "unknown_agent" }));
    expect(flow.workflow).toBe(workflow);
    expect(model.calls).toBe(0);
  });

  it.each([
    ["A, B -> Writer", "A", 0],
    ["A, B -> Writer", "B", 0],
    ["A, B -> C, Writer", "A", 0],
    ["A -> B, C -> Writer", "A", 0],
    ["B -> A, C -> Writer", "A", 1]
  ] as const)("rejects approval across a generated join in %s from %s", async (text, source, stepIndex) => {
    const { createAgentFlow, OmegaAgentFlowError } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const agents = specs(model.id, ["A", "B", "C", "Writer"]).map((agent) => ({
      ...agent, ...(agent.id === source ? { handoffPolicies: [{ toAgentId: "Writer", requireApproval: true }] } : {})
    }));
    const app = createOmega({ agents, providers: [model] });
    const error = expect.objectContaining({
      code: "approval_across_parallel_step", agentId: source, stepIndex,
      message: expect.stringContaining(`${source} -> Writer`)
    });
    expect(() => createAgentFlow({ flow: text, app })).toThrow(OmegaAgentFlowError);
    expect(() => createAgentFlow({ flow: text, app })).toThrow(error);
    const flow = createAgentFlow({ flow: `${source} -> Writer`, app });
    const workflow = flow.workflow;
    const steps = flow.steps;
    expect(() => flow.rearrange(text)).toThrow(OmegaAgentFlowError);
    expect(() => flow.rearrange(text)).toThrow(error);
    expect(flow.workflow).toBe(workflow);
    expect(flow.steps).toBe(steps);
    expect(model.calls).toBe(0);
  });

  it.each(["flow.run", "flow.resume", "app.runWorkflow", "app.resumeWorkflow", "override.run", "override.resume"] as const)(
    "revalidates join approval at admission through %s", async (entry) => {
      const { createAgentFlow } = await load();
      const model = functionModel({ respond: (request) => request.agent.id });
      const agents = specs(model.id, ["A", "B", "Writer"]);
      const app = createOmega({ agents, providers: [model] });
      const flow = createAgentFlow({ flow: "A, B -> Writer", app });
      const a = flow.workflow.nodes.find((node) => node.label === "A")!.id;
      const paused = await flow.run({ input: "start" }, { breakpoints: { before: [a] } });
      expect(paused.status).toBe("waiting");
      expect(model.calls).toBe(0);
      const checkpoint = paused.checkpoints.at(-1)!;
      const restricted = { ...agents[0]!, handoffPolicies: [{ toAgentId: "Writer", requireApproval: true }] };
      if (!entry.startsWith("override")) app.registerAgent(restricted);
      const events: string[] = [];
      const options = { onEvent: (event: AgentWorkflowStreamEvent) => { events.push(event.kind); } };
      const pending = entry === "flow.run" ? flow.run({ input: "start" }, options)
        : entry === "flow.resume" ? flow.resume({ input: "start" }, { ...options, checkpoint })
        : entry === "app.runWorkflow" ? app.runWorkflow(flow.workflow, "start", options)
        : entry === "app.resumeWorkflow" ? app.resumeWorkflow(flow.workflow, "start", { ...options, checkpoint })
        : entry === "override.run" ? app.runWorkflow(flow.workflow, "start", { ...options, agents: [restricted] })
        : app.resumeWorkflow(flow.workflow, "start", { ...options, checkpoint, agents: [restricted] });
      await expect(pending).rejects.toMatchObject({
        code: "approval_across_parallel_step", agentId: "A", stepIndex: 0
      });
      expect(model.calls).toBe(0);
      expect(events).not.toContain("workflow.started");
    }
  );

  it("rejects resume when a completed source now requires approval across the join", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => `${request.agent.id} reply` });
    const agents = specs(model.id, ["A", "B", "Writer"]);
    const app = createOmega({ agents, providers: [model] });
    const flow = createAgentFlow({ flow: "A, B -> Writer", app });
    const writer = flow.workflow.nodes.find((node) => node.label === "Writer")!.id;
    const paused = await flow.run({ input: "start" }, { breakpoints: { before: [writer] } });
    expect(paused.status).toBe("waiting");
    expect(paused.results.A![0]).toMatchObject({ status: "succeeded", output: { content: "A reply" } });
    expect(model.requests.map((request) => request.agent.id).sort()).toEqual(["A", "B"]);

    app.registerAgent({ ...agents[0]!, handoffPolicies: [{ toAgentId: "Writer", requireApproval: true }] });
    const events: string[] = [];
    await expect(flow.resume({ input: "start" }, {
      checkpoint: paused.checkpoints.at(-1)!, onEvent: (event) => { events.push(event.kind); }
    })).rejects.toMatchObject({ code: "approval_across_parallel_step", agentId: "A", stepIndex: 0 });
    expect(events).not.toContain("workflow.started");
    expect(model.calls).toBe(2);
  });

  it.each(["run", "resume"] as const)("admits a permissive override of the registered join policy on %s", async (entry) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => `${request.agent.id} reply` });
    const agents = specs(model.id, ["A", "B", "Writer"]);
    const app = createOmega({ agents, providers: [model] });
    const flow = createAgentFlow({ flow: "A, B -> Writer", app });
    const a = flow.workflow.nodes.find((node) => node.label === "A")!.id;
    const paused = entry === "resume" ? await flow.run({ input: "start" }, { breakpoints: { before: [a] } }) : undefined;
    if (paused) expect(paused.status).toBe("waiting");
    expect(model.calls).toBe(0);

    app.registerAgent({ ...agents[0]!, handoffPolicies: [{ toAgentId: "Writer", requireApproval: true }] });
    const options = { agents: [{ ...agents[0]!, handoffPolicies: [{ toAgentId: "Writer", requireApproval: false }] }] };
    const result = paused
      ? await app.resumeWorkflow(flow.workflow, "start", { ...options, checkpoint: paused.checkpoints.at(-1)! })
      : await app.runWorkflow(flow.workflow, "start", options);
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("Writer reply");
    expect(model.requests.map((request) => request.agent.id).sort()).toEqual(["A", "B", "Writer"]);
    expect(app.getAgent("A").handoffPolicies).toEqual([{ toAgentId: "Writer", requireApproval: true }]);
  });

  it.each(["content wrapper", "joined output"] as const)("ignores inherited serialization on compiled %s", async (site) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => `${request.agent.id} reply` });
    const flow = createAgentFlow({
      flow: site === "content wrapper" ? "A -> Writer" : "A, B -> Writer",
      agents: specs(model.id, ["A", "B", "Writer"]), options: { providers: [model] }
    });
    const predecessor = flow.workflow.nodes.find((node) => site === "content wrapper"
      ? node.label === "A" : Array.isArray(node.config?.input))!.id;
    const prototype = site === "content wrapper" ? Object.prototype : Array.prototype;
    const previous = Object.getOwnPropertyDescriptor(prototype, "toJSON");
    const restore = () => {
      if (previous) Object.defineProperty(prototype, "toJSON", previous);
      else Reflect.deleteProperty(prototype, "toJSON");
    };
    let result: Awaited<ReturnType<typeof flow.run>>;
    try {
      result = await flow.run({ input: "start" }, {
        onEvent: (event) => {
          if (event.kind !== "workflow.step.finished" || event.nodeId !== predecessor) return;
          Object.defineProperty(prototype, "toJSON", { configurable: true, value: function(this: object) {
            if (site === "content wrapper" && Object.keys(this).length === 1 && Object.hasOwn(this, "content")) {
              return { content: "not the captured value" };
            }
            // Target the frozen snapshot clone, not the ordinary downstream text serializer.
            if (site === "joined output" && Object.isFrozen(this) && Array.isArray(this) && this.length === 2
              && this.every((item) => Object.hasOwn(item, "agentId") && Object.hasOwn(item, "content"))) {
              return "not the captured join";
            }
            return this;
          } });
        },
        stepHooks: { agentRunOptions: ({ agent }) => { if (agent.id === "Writer") restore(); return {}; } }
      });
    } finally { restore(); }
    expect(result.status).toBe("succeeded");
    const expected = site === "content wrapper" ? "A reply" : [{ agentId: "A", content: "A reply" }, { agentId: "B", content: "B reply" }];
    const writerInput = userContent(model.requests.find((request) => request.agent.id === "Writer")!);
    expect(site === "content wrapper" ? writerInput : JSON.parse(String(writerInput))).toEqual(expected);
    expect(result.steps.find((step) => step.nodeId === predecessor)!.output).toMatchObject(
      site === "content wrapper" ? { content: expected } : expected
    );
  });

  it.each(["content wrapper", "joined output"] as const)("shields descendants of noncallable own toJSON on compiled %s", async (site) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({
      flow: site === "content wrapper" ? "A -> Writer" : "A, B -> Writer",
      agents: specs(model.id, ["A", "B", "Writer"]), options: { providers: [model] }
    });
    const writer = flow.workflow.nodes.find((node) => node.label === "Writer")!.id;
    const predecessor = flow.workflow.nodes.find((node) => site === "content wrapper"
      ? node.label === "A" : Array.isArray(node.config?.input))!.id;
    const paused = await flow.run({ input: "start" }, { breakpoints: { before: [writer] } });
    expect(paused.status).toBe("waiting");
    const checkpoint = JSON.parse(JSON.stringify(paused.checkpoints.at(-1)!)) as AgentWorkflowCheckpoint;
    const payload = { toJSON: null, nested: { value: "captured" } };
    const expected = site === "content wrapper" ? payload : [{ agentId: "A", content: payload }, { agentId: "B", content: "B" }];
    const output = site === "content wrapper" ? { content: payload } : expected;
    (checkpoint.state.nodes as JsonObject)[predecessor] = output;
    (checkpoint.state.steps as JsonObject[]).find((step) => step.nodeId === predecessor)!.output = output;
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    const restore = () => {
      if (previous) Object.defineProperty(Object.prototype, "toJSON", previous);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    };
    const nestedIn = (value: unknown) => {
      const record = (site === "content wrapper" ? value : (value as JsonObject[])[0]) as { content: typeof payload };
      return record.content.nested;
    };
    // Returned steps are history, not the execution map Writer reads. Observe the real
    // resume seed without replacing the runner or mutating the checkpoint fixture.
    const runner = AgentWorkflowRunner.prototype as unknown as { executeWorkflow: AgentWorkflowRunner["executeWorkflow"] };
    const execute = vi.spyOn(runner, "executeWorkflow");
    let executionNestedFrozen: boolean | undefined;
    const observed: string[] = [];
    let result: Awaited<ReturnType<typeof flow.resume>>;
    try {
      result = await flow.resume({ input: "start" }, { checkpoint,
        onEvent: (event) => {
          // Restoration captures frozen JSON before this event. Only attack that snapshot,
          // not unrelated mutable trace/checkpoint or downstream text serialization.
          if (event.kind !== "workflow.started") return;
          const nested = nestedIn(execute.mock.lastCall![2].state.nodeOutputs.get(predecessor));
          executionNestedFrozen = nested.value === "captured" && Object.isFrozen(nested);
          Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value: function(this: object) {
            return Object.isFrozen(this) && Object.getOwnPropertyDescriptor(this, "value")?.value === "captured"
              ? { value: "changed by inherited hook" } : this;
          } });
          observed.push(event.kind);
        },
        stepHooks: { agentRunOptions: ({ agent }) => {
          if (agent.id === "Writer") { restore(); observed.push("Writer.agentRunOptions"); }
          return {};
        } }
      });
    } finally { restore(); execute.mockRestore(); }
    expect(executionNestedFrozen, "restored execution-map descendant is frozen at workflow.started").toBe(true);
    expect(observed).toEqual(["workflow.started", "Writer.agentRunOptions"]);
    expect(result.status).toBe("succeeded");
    const retained = result.steps.find((step) => step.nodeId === predecessor)!.output;
    expect(retained).toEqual(output);
    expect(Object.isFrozen(retained)).toBe(true);
    expect(Object.isFrozen(nestedIn(retained))).toBe(true);
    const writerInput = userContent(model.requests.find((request) => request.agent.id === "Writer")!);
    expect(JSON.parse(String(writerInput))).toEqual(expected);
  });

  it.each(["A -> Writer", "A -> B, Writer"])("keeps direct handoff approval waiting, denial and approved resume in %s", async (text) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({
      flow: text, agents: specs(model.id, ["A", "B", "Writer"]).map((agent) => ({
        ...agent, ...(agent.id === "A" ? { handoffPolicies: [{ toAgentId: "Writer", requireApproval: true }] } : {})
      })), options: { providers: [model] }
    });
    const parked = await flow.run({ input: "start" });
    expect(parked.status).toBe("waiting");
    expect(model.requests.map((request) => request.agent.id)).not.toContain("Writer");
    const waiting = parked.results.Writer![0]!.waiting!;
    const approvalId = String(waiting.approvalId);
    expect(waiting).toMatchObject({ kind: "approval", approvalId: expect.any(String), reason: expect.stringContaining("A to Writer") });
    const checkpoint = JSON.parse(JSON.stringify(parked.checkpoints.at(-1)!)) as AgentWorkflowCheckpoint;
    const denied = await flow.resume({ input: "start", metadata: {
      workflowApprovals: { [approvalId]: { approved: false, reason: "Denied" } }
    } }, { checkpoint });
    expect(denied.status).toBe("failed");
    expect(denied.results.Writer![0]!.error).toContain("was rejected: Denied");
    expect(model.requests.map((request) => request.agent.id)).not.toContain("Writer");
    const approved = await flow.resume({ input: "start", metadata: {
      workflowApprovals: { [approvalId]: true }
    } }, { checkpoint });
    expect(approved.status).toBe("succeeded");
    expect(approved.results.Writer![0]).toMatchObject({ status: "succeeded", input: "A" });
    expect(model.requests.filter((request) => request.agent.id === "A")).toHaveLength(1);
    expect(model.requests.filter((request) => request.agent.id === "Writer")).toHaveLength(1);
  });

  it.each([
    ["A, B -> Writer", "Writer", false],
    ["A, B -> Writer", "C", true],
    ["Writer -> A, B", "Writer", true],
    ["A, Writer", "Writer", true]
  ] as const)("allows %s when A's policy to %s with requireApproval=%s does not cross a join", async (text, toAgentId, requireApproval) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({
      flow: text, agents: specs(model.id, ["A", "B", "C", "Writer"]).map((agent) => ({
        ...agent, ...(agent.id === "A" ? { handoffPolicies: [{ toAgentId, requireApproval }] } : {})
      })), options: { providers: [model] }
    });
    expect((await flow.run({ input: "start" })).status).toBe("succeeded");
  });

  it("runs Planner alone, specialists in real parallel, and Writer after ordered labelled fan-in", async () => {
    const { createAgentFlow } = await load();
    const gates = new Map(ids.map((id) => [id, deferred()]));
    const started: string[] = [];
    const finished: string[] = [];
    const model = functionModel({ respond: async (request) => {
      const id = request.agent.id;
      started.push(id);
      await gates.get(id)!.promise;
      finished.push(id);
      return `${id} result`;
    } });
    const flow = createAgentFlow({ flow: example, agents: specs(model.id), options: { providers: [model] } });
    const pending = flow.run({ input: "Research the launch" });
    try {
      await vi.waitFor(() => expect(started).toEqual(["Planner"]));
      expect(finished).toEqual([]);
      gates.get("Planner")!.resolve();
      await vi.waitFor(() => expect(started).toEqual(["Planner", "Tech", "Market", "Legal"]));
      expect(finished).toEqual(["Planner"]);
      for (const id of ["Legal", "Market"]) gates.get(id)!.resolve();
      await vi.waitFor(() => expect(finished).toEqual(["Planner", "Legal", "Market"]));
      expect(started).not.toContain("Writer");
      gates.get("Tech")!.resolve();
      await vi.waitFor(() => expect(started.at(-1)).toBe("Writer"));
      gates.get("Writer")!.resolve();
      const result = await pending;
      expect(result.status).toBe("succeeded");
      expect(result.output).toBe("Writer result");
      expect(result.failedAgentIds).toEqual([]);
      expect(Object.keys(result.results)).toEqual(ids);
      expect(userContent(model.requests[0]!)).toBe("Research the launch");
      for (const id of ["Tech", "Market", "Legal"]) {
        expect(userContent(model.requests.find((request) => request.agent.id === id)!)).toBe("Planner result");
      }
      expect(JSON.parse(String(userContent(model.requests.find((request) => request.agent.id === "Writer")!))))
        .toEqual(["Tech", "Market", "Legal"].map((agentId) => ({ agentId, content: `${agentId} result` })));
      expect(new Set(["Tech", "Market", "Legal"].map((id) => result.results[id]![0]!.superstep)).size).toBe(1);
      expect(result.checkpoints.length).toBeGreaterThan(0);
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await pending;
    }
  });

  it("rearranges the next run without rebuilding the app, agents or providers", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => `${request.agent.id} result` });
    const app = createOmega({ agents: specs(model.id), providers: [model] });
    const flow = createAgentFlow({ flow: example, app });
    const agent = app.getAgent("Writer");
    const runtime = app.runtime;
    expect((await flow.run({ input: "first" })).status).toBe("succeeded");
    flow.rearrange("Planner -> Writer");
    const result = await flow.run({ input: "second" });
    expect(result.status).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id)).toEqual([...ids, "Planner", "Writer"]);
    expect(userContent(model.requests.at(-1)!)).toBe("Planner result");
    expect(flow.app).toBe(app);
    expect(flow.app.runtime).toBe(runtime);
    expect(flow.app.getAgent("Writer")).toBe(agent);
    expect(flow.app.providers.get(model.id)).toBe(model);
  });

  it("keeps an in-flight run bound to its original plan during rearrangement", async () => {
    const { createAgentFlow } = await load();
    const gate = deferred();
    const model = functionModel({ respond: async (request) => {
      if (request.agent.id === "Planner") await gate.promise;
      return request.agent.id;
    } });
    const flow = createAgentFlow({ flow: example, agents: specs(model.id), options: { providers: [model] } });
    const pending = flow.run({ input: "first" });
    try {
      await vi.waitFor(() => expect(model.calls).toBe(1));
      flow.rearrange("Writer");
    } finally { gate.resolve(); }
    expect(Object.keys((await pending).results)).toEqual(ids);
    expect(Object.keys((await flow.run({ input: "second" })).results)).toEqual(["Writer"]);
  });

  it("returns a labelled final parallel list and retains repeated agent occurrences", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request, { call }) => `${request.agent.id} ${call}` });
    const flow = createAgentFlow({ flow: "Planner -> Planner, Writer", agents: specs(model.id), options: { providers: [model] } });
    const result = await flow.run({ input: "start" });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual([
      { agentId: "Planner", content: "Planner 2" }, { agentId: "Writer", content: "Writer 3" }
    ]);
    expect(result.results.Planner).toHaveLength(2);
    expect(result.results.Planner![0]!.nodeId).not.toBe(result.results.Planner![1]!.nodeId);
    expect(model.requests.slice(1).map(userContent)).toEqual(["Planner 1", "Planner 1"]);
  });

  it("keeps JSON input including omegaCommand as data for every first-step agent", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({ flow: "Planner, Writer", agents: specs(model.id), options: { providers: [model] } });
    const input = { omegaCommand: { goto: "not-a-node" }, topic: "a literal document" };
    const result = await flow.run({ input });
    expect(result.status).toBe("succeeded");
    expect(model.requests.map((request) => JSON.parse(String(userContent(request))))).toEqual([input, input]);
    expect(result.output).toEqual([{ agentId: "Planner", content: "Planner" }, { agentId: "Writer", content: "Writer" }]);
  });

  it("compiles adjacent parallel steps with linear edges and broadcasts the same ordered fan-in", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({ flow: "Tech, Market -> Legal, Writer", agents: specs(model.id), options: { providers: [model] } });
    const result = await flow.run({ input: "start" });
    expect(result.status).toBe("succeeded");
    const expected = [{ agentId: "Tech", content: "Tech" }, { agentId: "Market", content: "Market" }];
    for (const id of ["Legal", "Writer"]) {
      expect(JSON.parse(String(userContent(model.requests.find((request) => request.agent.id === id)!)))).toEqual(expected);
    }
    const wideIds = Array.from({ length: 40 }, (_, index) => `Agent_${index}`);
    const wide = createAgentFlow({ flow: `${wideIds.join(",")} -> ${wideIds.join(",")}`, agents: specs(model.id, wideIds), options: { providers: [model] } });
    expect(wide.workflow.nodes).toHaveLength(84);
    expect(wide.workflow.edges).toHaveLength(161);
  });

  it("fails with the parallel agent named and never starts Writer", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => {
      if (request.agent.id === "Market") throw new Error("scripted specialist failure");
      return `${request.agent.id} result`;
    } });
    const flow = createAgentFlow({ flow: example, agents: specs(model.id), options: { providers: [model] } });
    const result = await flow.run({ input: "start" });
    expect(result.status).toBe("failed");
    expect(result.failedAgentIds).toEqual(["Market"]);
    expect(result.results.Market![0]).toMatchObject({ status: "failed", error: expect.stringContaining("scripted specialist failure") });
    expect(model.requests.map((request) => request.agent.id)).not.toContain("Writer");
    expect(result.checkpoints.at(-1)?.phase).toBe("failed");
  });

  it("propagates cancellation to the provider and stops pending steps", async () => {
    const { createAgentFlow } = await load();
    const controller = new AbortController();
    const model = functionModel({ respond: (request) => new Promise<string>((_resolve, reject) => {
      const abort = () => reject(new Error("scripted provider aborted"));
      if (request.signal?.aborted) abort();
      else request.signal?.addEventListener("abort", abort, { once: true });
    }) });
    const flow = createAgentFlow({ flow: example, agents: specs(model.id), options: { providers: [model] } });
    const pending = flow.run({ input: "cancel me", signal: controller.signal });
    try { await vi.waitFor(() => expect(model.calls).toBe(1)); }
    finally { controller.abort(); }
    expect((await pending).status).toBe("failed");
    expect(model.requests[0]!.signal?.aborted).toBe(true);
    expect(model.requests.map((request) => request.agent.id)).toEqual(["Planner"]);
  });

  it("resumes a persisted checkpoint after a simulated Writer crash without replaying completed agents", async () => {
    const { createAgentFlow } = await load();
    const directory = await mkdtemp(join(tmpdir(), "omega-agent-flow-"));
    try {
      const file = join(directory, "runs.json");
      const store = new FileWorkflowRunStore(file);
      const model = functionModel({ respond: (request) => {
        if (request.agent.id === "Writer") throw new Error("simulated Writer crash");
        return `${request.agent.id} result`;
      } });
      const flow = createAgentFlow({ flow: example, agents: specs(model.id), options: { providers: [model] } });
      const input = { input: "persist this", orgId: "tenant-one", workspaceId: "workspace-one" };
      const steps: AgentWorkflowStepResult[] = [];
      const checkpoints: AgentWorkflowCheckpoint[] = [];
      // Persist each completed superstep, not the failure/final result: simulates losing the Writer process.
      const failed = await flow.run(input, { onEvent: async (event) => {
        if (event.kind === "workflow.step.finished" && event.step) steps.push(event.step);
        if (event.kind !== "workflow.checkpointed" || event.checkpoint?.phase !== "after_superstep") return;
        checkpoints.push(event.checkpoint);
        await store.save({ workflow: flow.workflow, input, run: {
          id: event.workflowRunId, workflowId: event.workflowId, traceId: event.traceId,
          status: "waiting", startedAt: event.timestamp, endedAt: event.timestamp,
          supersteps: event.checkpoint.superstep + 1, output: null,
          steps: [...steps], checkpoints: [...checkpoints]
        } });
      } });
      expect(failed.status).toBe("failed");
      expect(failed.failedAgentIds).toEqual(["Writer"]);
      const stored = (await new FileWorkflowRunStore(file).get(failed.id))!;
      const recoveredModel = functionModel({ respond: (request) => `${request.agent.id} recovered` });
      const recovered = createAgentFlow({ flow: example, agents: specs(recoveredModel.id), options: { providers: [recoveredModel] } });
      expect(recovered.workflow).toEqual(stored.workflow);
      const resumed = await recovered.resume(stored.input, { checkpoint: workflowRunCheckpoint(stored, "latest") });
      expect(resumed.status).toBe("succeeded");
      expect(resumed.output).toBe("Writer recovered");
      expect(recoveredModel.requests.map((request) => request.agent.id)).toEqual(["Writer"]);
      expect(Object.keys(resumed.results)).toEqual(ids);
      expect(JSON.parse(String(userContent(recoveredModel.requests[0]!))))
        .toEqual(["Tech", "Market", "Legal"].map((agentId) => ({ agentId, content: `${agentId} result` })));
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("refuses to resume a checkpoint against a rearranged plan", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({ flow: "Planner -> Writer", agents: specs(model.id), options: { providers: [model] } });
    const result = await flow.run({ input: "first" });
    flow.rearrange("Writer -> Planner");
    await expect(flow.resume({ input: "first" }, { checkpoint: result.checkpoints[1]! })).rejects.toThrow();
    expect(model.calls).toBe(2);
  });

  it("carries tenancy, tracing events and step hooks through the existing app", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: () => "ok" });
    const flow = createAgentFlow({ flow: "Planner -> Writer", agents: specs(model.id), options: { providers: [model] } });
    const seen: unknown[] = [];
    const events: string[] = [];
    const result = await flow.run({ input: "start", orgId: "org", workspaceId: "workspace", userId: "user", sessionId: "session" }, {
      stepHooks: { agentRunOptions: ({ runInput }) => { seen.push(runInput); return {}; } },
      onEvent: (event) => { events.push(event.kind); }
    });
    expect(result.status).toBe("succeeded");
    expect(seen).toHaveLength(2);
    for (const input of seen) expect(input).toMatchObject({ orgId: "org", workspaceId: "workspace", userId: "user", sessionId: "session" });
    expect(events).toContain("workflow.checkpointed");
    expect(events).toContain("workflow.finished");
  });

  it("freezes generated node configs without prototypes", async () => {
    const { createAgentFlow } = await load();
    const flow = createAgentFlow({ flow: example, agents: specs("echo") });
    for (const node of flow.workflow.nodes) {
      expect(Object.getPrototypeOf(node.config)).toBe(null);
      expect(Object.isFrozen(node.config)).toBe(true);
    }
  });

  it.each(["flow", "runner"] as const)("keeps the registered provider agent identity in %s when Object.prototype holds an agent", async (mode) => {
    const { createAgentFlow } = await load();
    const { AgentWorkflowRunner } = await import("./workflow.js");
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({ flow: "Planner", agents: specs(model.id), options: { providers: [model] } });
    const runner = new AgentWorkflowRunner({ runtime: flow.app.runtime, agents: specs(model.id) });
    // The direct runner must also protect callers with ordinary, non-compiled config objects.
    const workflow = { ...flow.workflow, nodes: flow.workflow.nodes.map((node) => ({ ...node, config: { ...node.config } })) };
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "agent");
    let result: AgentWorkflowRunOutput;
    try {
      Object.defineProperty(Object.prototype, "agent", {
        configurable: true, writable: true, value: specs(model.id, ["Other"])[0]!
      });
      result = mode === "flow" ? await flow.run({ input: "start" }) : await runner.run(workflow, { input: "start" });
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "agent", previous);
      else Reflect.deleteProperty(Object.prototype, "agent");
    }
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("Planner");
    expect(model.requests.map((request) => request.agent.id)).toEqual(["Planner"]);
  });

  it.each(["userId", "orgId", "workspaceId"] as const)("rejects trap-only %s on run before provider dispatch", async (key) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: () => "unused" });
    const flow = createAgentFlow({ flow: "Planner", agents: specs(model.id), options: { providers: [model] } });
    const input = new Proxy({ input: "start" }, {
      get: (target, field, receiver) => field === key ? "scope-from-trap" : Reflect.get(target, field, receiver)
    });
    await expect(flow.run(input)).rejects.toThrow(TypeError);
    expect(model.calls).toBe(0);
  });

  it.each(["userId", "orgId", "workspaceId"] as const)("rejects trap-only %s on resume before provider dispatch", async (key) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: () => "unused" });
    const flow = createAgentFlow({ flow: "Planner", agents: specs(model.id), options: { providers: [model] } });
    const agentNode = flow.workflow.nodes.find((node) => node.kind === "agent")!;
    const paused = await flow.run({ input: "start" }, { breakpoints: { before: [agentNode.id] } });
    expect(paused.status).toBe("waiting");
    const input = new Proxy({ input: "start" }, {
      get: (target, field, receiver) => field === key ? "scope-from-trap" : Reflect.get(target, field, receiver)
    });
    await expect(flow.resume(input, { checkpoint: paused.checkpoints.at(-1)! })).rejects.toThrow(TypeError);
    expect(model.calls).toBe(0);
  });

  it.each(["compiled", "descriptor copy", "JSON copy"])("uses state-root-free chain inputs only for the compiled flow identity (%s)", async (mode) => {
    const { createAgentFlow } = await load();
    const length = 8;
    const model = functionModel({ respond: (_request, { call }) => `answer ${call}` });
    const flow = createAgentFlow({
      flow: Array.from({ length }, () => "Planner").join(" -> "),
      agents: specs(model.id, ["Planner"]), options: { providers: [model] }
    });
    // Even copying every own descriptor must not transfer the compiler's identity marker.
    const workflow: typeof flow.workflow = mode === "compiled" ? flow.workflow
      : mode === "descriptor copy" ? Object.create(Object.getPrototypeOf(flow.workflow), Object.getOwnPropertyDescriptors(flow.workflow))
      : JSON.parse(JSON.stringify(flow.workflow));
    const mappedNodes = new Set(workflow.nodes.filter((node) =>
      typeof node.config?.inputFrom === "string" && node.config.inputFrom.endsWith(".content")).map((node) => node.id));
    const previousOutputs = new Set<unknown>();
    const serializedHistory: boolean[] = [];
    const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
    let result: AgentWorkflowRunOutput;
    try {
      const options = { onEvent: (event: AgentWorkflowStreamEvent) => {
        if (event.kind === "workflow.step.started") serialize.mockClear();
        if (event.kind === "workflow.step.finished") {
          if (mappedNodes.has(event.nodeId!)) {
            serializedHistory.push(serialize.mock.calls.some(([value]) => previousOutputs.has(value)));
          }
          previousOutputs.add(event.step!.output);
        }
      } };
      result = mode === "compiled" ? await flow.run({ input: "start" }, options)
        : await flow.app.runWorkflow(workflow, "start", options);
    } finally {
      serialize.mockRestore();
    }
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe(`answer ${length}`);
    expect(model.requests.map(userContent)).toEqual(["start", ...Array.from({ length: length - 1 }, (_, index) => `answer ${index + 1}`)]);
    expect(mappedNodes.size).toBe(length);
    expect(serializedHistory).toEqual(Array.from({ length }, () => mode !== "compiled"));
    // The optimization is only for input resolution, never checkpoint persistence.
    expect(Object.keys(result.checkpoints.at(-1)!.state.nodes!)).toHaveLength(length + 2);
  });

  it("captures compiled outputs before input and tool-result getters can change later inputs or resume", async () => {
    const { createAgentFlow } = await load();
    let retained: JsonObject | undefined;
    let captured: JsonObject | undefined;
    let inputMutationAttempts = 0;
    let toolMutationAttempts = 0;
    let sameEventOutput = false;
    const toolContent = { get value() {
      if (retained !== undefined) {
        toolMutationAttempts += 1;
        Reflect.set(retained, "content", "cached");
      }
      return "tool value";
    } };
    const input = { get value() {
      if (retained !== undefined) {
        inputMutationAttempts += 1;
        Reflect.set(retained, "content", "normalized");
      }
      return "start";
    } };
    const model = functionModel({ respond: (request) => {
      if (request.agent.id !== "A") return String(userContent(request));
      return request.messages.some((message) => message.role === "tool") ? "cached" : {
        toolCalls: [{ id: "capture-call", name: "capture-result", arguments: {} }]
      };
    } });
    const flow = createAgentFlow({
      flow: "A -> B", agents: specs(model.id, ["A", "B"]).map((agent) => ({
        ...agent, tools: agent.id === "A" ? ["capture-result"] : []
      })), options: { providers: [model], tools: [defineTool({
        name: "capture-result", description: "Return a getter-bearing fixture.",
        inputSchema: { type: "object" }, execute: () => toolContent
      })] }
    });
    const a = flow.workflow.nodes.find((node) => node.label === "A")!.id;
    const result = await flow.run({ input }, { onEvent: (event) => {
      if (event.kind !== "workflow.step.finished" || event.nodeId !== a) return;
      retained = event.step!.output as JsonObject;
      sameEventOutput = event.output === retained;
      captured = workflowValues.jsonForWorkflowValue(retained) as JsonObject;
      // Exercise the original nested hook even after the output has detached from it.
      void toolContent.value;
    } });
    expect(result.status).toBe("succeeded");
    expect(captured!.content).toBe("cached");
    const checkpoint = JSON.parse(JSON.stringify(result.checkpoints.find((entry) =>
      entry.phase === "after_superstep" && entry.completedNodeIds.includes(a))!)) as AgentWorkflowCheckpoint;
    // Compare the same captured state through the copied graph's slow resolver, not the
    // intentionally unchanged completion semantics of a fresh, ordinary workflow.
    const copied = JSON.parse(JSON.stringify(flow.workflow)) as typeof flow.workflow;
    const slow = await flow.app.resumeWorkflow(copied, input, { checkpoint });
    const resumed = await flow.resume({ input }, { checkpoint });
    expect(slow.status).toBe("succeeded");
    expect(resumed.status).toBe("succeeded");
    expect(model.requests.filter((request) => request.agent.id === "B").map(userContent))
      .toEqual([captured!.content, captured!.content, captured!.content]);
    expect(result.output).toBe(captured!.content);
    expect(slow.output).toBe(result.output);
    expect(resumed.output).toBe(result.output);
    expect(inputMutationAttempts).toBeGreaterThan(0);
    expect(toolMutationAttempts).toBeGreaterThan(0);
    expect(sameEventOutput).toBe(true);
    expect(Object.isFrozen(retained)).toBe(true);
    const toolResults = retained!.toolResults as JsonObject[];
    expect(Object.isFrozen(toolResults)).toBe(true);
    expect(Object.isFrozen(toolResults[0]!.content)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(toolResults[0]!.content, "value"))
      .toMatchObject({ value: "tool value", writable: false });
    expect(checkpoint.state.nodes).toMatchObject({ [a]: captured });
  });

  it("detaches and deeply freezes retained step outputs before later agents receive them", async () => {
    const { createAgentFlow } = await load();
    const source = { nested: { value: "original" } };
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({ flow: "A -> B", agents: specs(model.id, ["A", "B"]), options: { providers: [model] } });
    let retained: JsonObject | undefined;
    const writes: boolean[] = [];
    const result = await flow.run({ input: source }, { onEvent: (event) => {
      if (event.kind !== "workflow.step.finished") return;
      if (event.nodeKind === "input") {
        const output = event.step!.output as { value: typeof source };
        writes.push(Reflect.set(output.value.nested, "value", "event mutation"));
        source.nested.value = "external mutation";
      }
      if (event.nodeId === flow.workflow.nodes.find((node) => node.label === "A")!.id) {
        retained = event.step!.output as JsonObject;
        writes.push(Reflect.set(retained, "content", "changed after completion"));
        writes.push(Reflect.set(event.step!, "output", { content: "replacement" }));
      }
    } });
    expect(result.status).toBe("succeeded");
    expect(JSON.parse(String(userContent(model.requests[0]!)))).toEqual({ nested: { value: "original" } });
    expect(userContent(model.requests[1]!)).toBe("A");
    expect(writes).toEqual([false, false, false]);
    expect(result.results.A![0]!.output).toBe(retained);
    expect(retained!.content).toBe("A");
    expect(Object.isFrozen(retained)).toBe(true);
  });

  it.each(["previousSteps", "checkpoint steps"] as const)("detaches and freezes persisted compiled outputs restored from %s", async (source) => {
    const { createAgentFlow } = await load();
    const nested = { nested: { value: "captured tool value" } };
    const model = functionModel({ respond: (request) => {
      if (request.agent.id === "B") return String(userContent(request));
      return request.messages.some((message) => message.role === "tool") ? "captured" : {
        toolCalls: [{ id: "resume-capture-call", name: "resume-capture", arguments: {} }]
      };
    } });
    const flow = createAgentFlow({
      flow: "A -> B", agents: specs(model.id, ["A", "B"]).map((agent) => ({
        ...agent, tools: agent.id === "A" ? ["resume-capture"] : []
      })), options: { providers: [model], tools: [defineTool({
        name: "resume-capture", description: "Return a nested deterministic fixture.",
        inputSchema: { type: "object" }, execute: () => nested
      })] }
    });
    const a = flow.workflow.nodes.find((node) => node.label === "A")!.id;
    const paused = await flow.run({ input: "start" }, { breakpoints: { after: [a] } });
    expect(paused.status).toBe("waiting");
    expect(model.requests.some((request) => request.agent.id === "B")).toBe(false);
    const checkpoint = JSON.parse(JSON.stringify(paused.checkpoints.at(-1)!)) as AgentWorkflowCheckpoint;
    const previousSteps = JSON.parse(JSON.stringify(paused.steps)) as AgentWorkflowStepResult[];
    const retainedStep = source === "previousSteps" ? previousSteps.find((step) => step.nodeId === a)!
      : (checkpoint.state.steps as JsonObject[]).find((step) => step.nodeId === a)!;
    const retainedOutput = retainedStep.output as JsonObject;
    const retainedNested = ((retainedOutput.toolResults as JsonObject[])[0]!.content as typeof nested).nested;
    const captured = JSON.parse(JSON.stringify(retainedOutput)) as JsonObject;
    const written: AgentWorkflowCheckpoint[] = [];
    const writes: boolean[] = [];
    const resumed = await flow.resume({ input: "start" }, {
      checkpoint, ...(source === "previousSteps" ? { previousSteps } : {}),
      onEvent: (event) => {
        if (event.kind === "workflow.started") {
          writes.push(Reflect.set(retainedOutput, "content", "mutated after resume capture"));
          writes.push(Reflect.set(retainedNested, "value", "mutated nested value"));
          writes.push(Reflect.set(retainedStep, "output", { content: "replacement output" }));
        }
        if (event.kind === "workflow.checkpointed") written.push(event.checkpoint!);
      }
    });
    expect(resumed.status).toBe("succeeded");
    expect(writes).toEqual([true, true, true]); // Do not freeze caller-owned persisted records in place.
    expect(model.requests.filter((request) => request.agent.id === "B").map(userContent)).toEqual(["captured"]);
    expect(resumed.output).toBe("captured");
    const restored = resumed.results.A![0]!;
    const output = restored.output as JsonObject;
    expect(restored).not.toBe(retainedStep);
    expect(output).not.toBe(retainedOutput);
    expect(output).toEqual(captured);
    expect(Object.isFrozen(output)).toBe(true);
    expect(Object.isFrozen(output.toolResults)).toBe(true);
    const restoredNested = ((output.toolResults as JsonObject[])[0]!.content as typeof nested).nested;
    expect(Object.isFrozen(restoredNested)).toBe(true);
    expect(Reflect.set(restoredNested, "value", "late mutation")).toBe(false);
    expect(Reflect.set(output, "content", "late mutation")).toBe(false);
    expect(Reflect.set(restored, "output", { content: "late replacement" })).toBe(false);
    expect(written.length).toBeGreaterThan(0);
    for (const entry of written) {
      expect((entry.state.nodes as JsonObject)[a]).toEqual(captured);
      expect((entry.state.steps as JsonObject[]).find((step) => step.nodeId === a)!.output).toEqual(captured);
    }
  });

  it.each(["previousSteps", "checkpoint steps"] as const)("preserves ordinary workflow restored output behavior with %s", async (source) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({ flow: "A -> B", agents: specs(model.id, ["A", "B"]), options: { providers: [model] } });
    const workflow = JSON.parse(JSON.stringify(flow.workflow)) as typeof flow.workflow;
    const a = workflow.nodes.find((node) => node.label === "A")!.id;
    const paused = await flow.app.runWorkflow(workflow, "start", { breakpoints: { after: [a] } });
    expect(paused.status).toBe("waiting");
    const checkpoint = JSON.parse(JSON.stringify(paused.checkpoints.at(-1)!)) as AgentWorkflowCheckpoint;
    const previousSteps = JSON.parse(JSON.stringify(paused.steps)) as AgentWorkflowStepResult[];
    const retained = previousSteps.find((step) => step.nodeId === a)!;
    const resumed = await flow.app.resumeWorkflow(workflow, "start", {
      checkpoint, ...(source === "previousSteps" ? { previousSteps } : {}),
      onEvent: (event) => {
        if (event.kind === "workflow.started") Reflect.set(retained.output as JsonObject, "content", "ordinary mutation");
      }
    });
    expect(resumed.status).toBe("succeeded");
    expect(userContent(model.requests.at(-1)!)).toBe("A");
    const restored = resumed.steps.find((step) => step.nodeId === a)!;
    expect((restored.output as JsonObject).content).toBe(source === "previousSteps" ? "ordinary mutation" : "A");
    expect(Object.isFrozen(restored.output)).toBe(false);
    expect(Reflect.set(restored.output as JsonObject, "content", "late mutation")).toBe(true);
    expect(Reflect.set(restored, "output", { content: "late replacement" })).toBe(true);
  });

  it.each([2, 8])("resolves %i parallel pairs from required snapshots without serializing the state root", async (length) => {
    const { createAgentFlow } = await load();
    const names = Array.from({ length }, (_, index) => [`A${index}`, `B${index}`]);
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({
      flow: names.map((pair) => pair.join(", ")).join(" -> "), agents: specs(model.id, names.flat()),
      options: { providers: [model] }
    });
    const input = { value: "start" };
    const joins = new Set(flow.workflow.nodes.filter((node) => Array.isArray(node.config?.input)).map((node) => node.id));
    const serializedRoots: boolean[] = [];
    const joined: unknown[] = [];
    const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
    let result: AgentWorkflowRunOutput;
    try {
      result = await flow.run({ input }, { onEvent: (event) => {
        if (event.kind === "workflow.step.started" && joins.has(event.nodeId!)) serialize.mockClear();
        if (event.kind === "workflow.step.finished" && joins.has(event.nodeId!)) {
          serializedRoots.push(serialize.mock.calls.some(([value]) => value === input));
          joined.push(event.step!.input);
        }
      } });
    } finally { serialize.mockRestore(); }
    expect(result.status).toBe("succeeded");
    expect(joins.size).toBe(length);
    expect(serializedRoots).toEqual(Array.from({ length }, () => false));
    const expected = names.map((pair) => pair.map((agentId) => ({ agentId, content: agentId })));
    expect(joined).toEqual(expected);
    for (let index = 1; index < length; index += 1) {
      for (const agentId of names[index]!) {
        expect(JSON.parse(String(userContent(model.requests.find((request) => request.agent.id === agentId)!))))
          .toEqual(expected[index - 1]);
      }
    }
    expect(result.output).toEqual(expected.at(-1));
  });

  it.each(["node", "content"])("falls back for a generated fan-in with missing checkpoint %s", async (missing) => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: (request) => request.agent.id });
    const flow = createAgentFlow({ flow: "A, B", agents: specs(model.id, ["A", "B"]), options: { providers: [model] } });
    const input = { value: "start" };
    const a = flow.workflow.nodes.find((node) => node.label === "A")!.id;
    const join = flow.workflow.nodes.find((node) => Array.isArray(node.config?.input))!.id;
    const initial = await flow.run({ input });
    const checkpoint = JSON.parse(JSON.stringify(initial.checkpoints.find((entry) => entry.nextNodeIds.includes(join)))) as AgentWorkflowCheckpoint;
    const nodes = checkpoint.state.nodes as JsonObject;
    if (missing === "node") Reflect.deleteProperty(nodes, a);
    else Reflect.deleteProperty(nodes[a] as JsonObject, "content");
    const serialize = vi.spyOn(workflowValues, "jsonForWorkflowValue");
    let serializedRoot = false;
    let result: AgentWorkflowRunOutput;
    try {
      result = await flow.resume({ input }, { checkpoint, onEvent: (event) => {
        if (event.kind === "workflow.step.started" && event.nodeId === join) serialize.mockClear();
        if (event.kind === "workflow.step.finished" && event.nodeId === join) {
          serializedRoot = serialize.mock.calls.some(([value]) => value === input);
        }
      } });
    } finally { serialize.mockRestore(); }
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual([{ agentId: "A", content: null }, { agentId: "B", content: "B" }]);
    expect(serializedRoot).toBe(true);
    expect(model.calls).toBe(2);
  });

  it("completes a 512-step chain with the plan-derived default superstep budget", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: () => "answer" });
    const flow = createAgentFlow({
      flow: Array.from({ length: 512 }, () => "Planner").join(" -> "),
      agents: specs(model.id, ["Planner"]), options: { providers: [model] }
    });
    const result = await flow.run({ input: "start" });
    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("answer");
    expect(result.supersteps).toBe(514);
    expect(result.results.Planner).toHaveLength(512);
    expect(model.calls).toBe(512);
  }, 60_000);

  it("honours an explicit low maxSupersteps with the engine's typed step-limit result", async () => {
    const { createAgentFlow } = await load();
    const flow = createAgentFlow({ flow: "Planner -> Writer", agents: specs("echo") });
    const result = await flow.run({ input: "start" }, { maxSupersteps: 2 });
    expect(result.status).toBe("failed");
    expect(result.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 2 });
    expect(result.output).toEqual({ error: "Workflow exceeded max supersteps: 2" });
    expect(result.results.Writer).toBeUndefined();
  });

  it("includes every parallel fan-in in the default superstep budget", async () => {
    const { createAgentFlow } = await load();
    const model = functionModel({ respond: () => "answer" });
    const flow = createAgentFlow({
      flow: Array.from({ length: 33 }, () => "Planner, Writer").join(" -> "),
      agents: specs(model.id), options: { providers: [model] }
    });
    const result = await flow.run({ input: "start" });
    expect(result.status).toBe("succeeded");
    expect(result.supersteps).toBe(68);
    expect(model.calls).toBe(66);
  }, 30_000);

  it("offsets the resume budget by the checkpoint superstep and preserves explicit limits", async () => {
    const { createAgentFlow } = await load();
    let fail = true;
    const model = functionModel({ respond: () => {
      if (fail) throw new Error("retry after checkpoint");
      return "recovered";
    } });
    const flow = createAgentFlow({ flow: "Planner", agents: specs(model.id), options: { providers: [model] } });
    // Repeated failed attempts can put a checkpoint well beyond the original plan's depth.
    const failed = await flow.run({ input: "start" });
    const checkpoint = { ...failed.checkpoints.at(-1)!, superstep: 80 };
    fail = false;
    const limited = await flow.resume({ input: "start" }, { checkpoint, maxSupersteps: 81 });
    expect(limited.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 81 });
    const resumed = await flow.resume({ input: "start" }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("recovered");
    expect(resumed.results.Planner!.at(-1)!.superstep).toBe(81);
  });

  it("drains an active fan-out sibling when a step-finished event rejects", async () => {
    const { createAgentFlow } = await load();
    const bStarted = deferred();
    const releaseB = deferred();
    const aEvent = deferred();
    const bFinishedEvent = deferred();
    let bStopped = false;
    let settled = false;
    let stoppedAtSettlement = false;
    const events: string[] = [];
    let eventsAtSettlement: string[] = [];
    const model = functionModel({ respond: async (request) => {
      if (request.agent.id === "A") await bStarted.promise;
      if (request.agent.id === "B") {
        bStarted.resolve();
        await releaseB.promise;
        bStopped = true;
      }
      return request.agent.id;
    } });
    const flow = createAgentFlow({ flow: "A, B -> Writer", agents: specs(model.id, ["A", "B", "Writer"]), options: { providers: [model] } });
    const a = flow.workflow.nodes.find((node) => node.label === "A")!.id;
    const b = flow.workflow.nodes.find((node) => node.label === "B")!.id;
    const pending = flow.run({ input: "start" }, { onEvent: (event) => {
      if (event.nodeId === b) events.push(event.kind);
      if (event.kind === "workflow.step.finished" && event.nodeId === b) bFinishedEvent.resolve();
      if (event.kind === "workflow.step.finished" && event.nodeId === a) {
        aEvent.resolve();
        throw new Error("step event rejected");
      }
    } }).then((result) => {
      settled = true;
      stoppedAtSettlement = bStopped;
      eventsAtSettlement = [...events];
      return result;
    });
    let settledBeforeRelease = false;
    try {
      await aEvent.promise;
      // Let rejection handling finish without releasing B's deterministic provider gate.
      await new Promise<void>((resolve) => setImmediate(resolve));
      settledBeforeRelease = settled;
    } finally {
      releaseB.resolve();
      await bFinishedEvent.promise;
      await pending;
    }
    const result = await pending;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settledBeforeRelease).toBe(false);
    expect(stoppedAtSettlement).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.output).toEqual({ error: "step event rejected" });
    expect(events).toEqual(eventsAtSettlement);
    expect(model.requests.map((request) => request.agent.id)).toEqual(["A", "B"]);
  });

  it("does not accept flow or input fields from Object.prototype", async () => {
    const { createAgentFlow } = await load();
    const app = createOmega({ agents: specs("echo") });
    const flow = createAgentFlow({ flow: "Planner", app });
    const oldFlow = Object.getOwnPropertyDescriptor(Object.prototype, "flow");
    const oldInput = Object.getOwnPropertyDescriptor(Object.prototype, "input");
    Object.defineProperty(Object.prototype, "flow", { configurable: true, value: "Planner" });
    Object.defineProperty(Object.prototype, "input", { configurable: true, value: "inherited input" });
    try {
      expect(() => createAgentFlow({ app } as Parameters<typeof createAgentFlow>[0]))
        .toThrow(expect.objectContaining({ code: "empty_flow" }));
      await expect(flow.run({} as Parameters<typeof flow.run>[0])).rejects.toThrow("input");
    } finally {
      if (oldFlow) Object.defineProperty(Object.prototype, "flow", oldFlow);
      else Reflect.deleteProperty(Object.prototype, "flow");
      if (oldInput) Object.defineProperty(Object.prototype, "input", oldInput);
      else Reflect.deleteProperty(Object.prototype, "input");
    }
  });
});
