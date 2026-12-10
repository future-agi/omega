// Steering a running agent turn (run-steer.ts): a steer sent while a tool runs is folded into the run's next model
// request; one sent after the last tool resolves is not delivered. Deterministic: in-process models and tools.
import { describe, expect, it } from "vitest";
import { agent, createOmega, defineTool, ASK_AGENT_TOOL_NAME, type Message, type ModelRequest } from "./index.js";
import * as root from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";
import { functionModel } from "./testing.js";

const textOf = (content: Message["content"]): string => typeof content === "string" ? content : JSON.stringify(content);
const allText = (request: ModelRequest): string => request.messages.map((m) => textOf(m.content)).join("\n");
const hasTool = (request: ModelRequest): boolean => request.messages.some((m) => m.role === "tool");

function gate() {
  let open!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  return { open, opened, reached, entered };
}

describe("run steer", () => {
  it("is exported from the package root", () => {
    expect(typeof root.steerRun).toBe("function");
    expect(typeof root.isRunSteerable).toBe("function");
  });

  it("folds a steer sent while a tool runs into the next model request and resolves delivered at step 2", async () => {
    const g = gate();
    let runId = "";
    const slow = defineTool({
      name: "read_section", description: "Read a section.", inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => { runId = context.runId; g.entered(); await g.opened; return "section text"; }
    });
    const trace = new InMemoryTraceSink();
    const model = functionModel({ id: "m", respond: (request) => hasTool(request) ? "done" : { content: "", toolCalls: [{ id: "t1", name: "read_section", arguments: {} }] } });
    const app = createOmega({ providers: [model], trace, autoTracing: false, agents: [agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: "m", tools: [slow] })] });
    const running = app.run("reviewer", "Review it.");
    await g.reached;
    expect(root.isRunSteerable(runId)).toBe(true);
    const outcome = root.steerRun(runId, { message: "Focus on section 3.", from: "user:ada" });
    g.open();
    await running;
    await expect(outcome).resolves.toEqual({ status: "delivered", runId, agentId: "reviewer", agentName: "Reviewer", step: 2, afterTool: "read_section" });
    const second = model.requests[1]!;
    expect(allText(second)).toContain("[steer from user:ada] Focus on section 3.");
    expect(second.messages.at(-1)).toMatchObject({ role: "user" });
    expect(trace.events.find((e) => e.kind === "run.steer.delivered")).toMatchObject({ runId, data: { runId, step: 2, afterTool: "read_section", from: "user:ada" } });
    expect(root.isRunSteerable(runId)).toBe(false);
  });

  it("delivers into an asked run by its own run id", async () => {
    const g = gate();
    let childRunId = "";
    const slow = defineTool({
      name: "read_section", description: "Read a section.", inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => { childRunId = context.runId; g.entered(); await g.opened; return "section text"; }
    });
    const model = functionModel({
      id: "m",
      respond: (request) => {
        if (request.agent.id === "planner") return hasTool(request) ? "planned" : { content: "", toolCalls: [{ id: "a1", name: ASK_AGENT_TOOL_NAME, arguments: { agent: "reviewer", request: "Review section 1." } }] };
        return hasTool(request) ? "reviewed" : { content: "", toolCalls: [{ id: "t1", name: "read_section", arguments: {} }] };
      }
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "planner", name: "Planner", instructions: "Plan.", model: "m" }),
        agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: "m", tools: [slow] })
      ]
    });
    const running = app.run("planner", "Plan it.");
    await g.reached;
    const outcome = root.steerRun(childRunId, { message: "Skip the appendix." });
    g.open();
    await running;
    await expect(outcome).resolves.toMatchObject({ status: "delivered", runId: childRunId, agentId: "reviewer", agentName: "Reviewer", step: 2, afterTool: "read_section" });
    const childRequests = model.requests.filter((r) => r.agent.id === "reviewer");
    expect(allText(childRequests[1]!)).toContain("[steer from the user] Skip the appendix.");
    expect(model.requests.filter((r) => r.agent.id === "planner").map(allText).join("\n")).not.toContain("Skip the appendix.");
  });

  it("resolves not_delivered when the run settles before the next tool boundary", async () => {
    const g = gate();
    let runId = "";
    const slow = defineTool({
      name: "read_section", description: "Read a section.", inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => { runId = context.runId; g.entered(); return "section text"; }
    });
    const trace = new InMemoryTraceSink();
    const model = functionModel({
      id: "m",
      respond: async (request) => {
        if (!hasTool(request)) return { content: "", toolCalls: [{ id: "t1", name: "read_section", arguments: {} }] };
        await g.opened;
        return "done";
      }
    });
    const app = createOmega({ providers: [model], trace, autoTracing: false, agents: [agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: "m", tools: [slow] })] });
    const running = app.run("reviewer", "Review it.");
    await g.reached;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const outcome = root.steerRun(runId, { message: "Too late." });
    g.open();
    await running;
    await expect(outcome).resolves.toEqual({ status: "not_delivered", runId, agentId: "reviewer", agentName: "Reviewer", reason: "finished_first" });
    expect(trace.events.find((e) => e.kind === "run.steer.not_delivered")).toMatchObject({ runId, data: { runId, from: null } });
    expect(root.isRunSteerable(runId)).toBe(false);
  });

  it("answers not_running for an unknown run id", async () => {
    expect(root.isRunSteerable("run_missing")).toBe(false);
    await expect(root.steerRun("run_missing", { message: "Hello." })).resolves.toEqual({ status: "not_running", runId: "run_missing" });
  });
});
