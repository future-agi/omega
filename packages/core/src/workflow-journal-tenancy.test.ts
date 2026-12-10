import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  agent,
  agentStep,
  createOmega,
  defineTool,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  toolStep,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type ModelProvider,
  type OmegaWorkflow,
  type ToolDefinition
} from "./index.js";

// Workflow steps run under the run's orgId (L01-F1b, ruling 87; the L01-F1b verify's L1). Two orgs whose workflow
// runs reuse one userId and sessionId, on an app built with createOmega({ journal }): a step's run input dropped
// the orgId, so both orgs' agent steps were keyed alike and the second org's step replayed the first org's result.

interface Body { readonly org: string | null; readonly user: string | null; readonly session: string | null }

function balanceTool(bodies: Body[]): ToolDefinition {
  let clock = 0;
  return defineTool({
    name: "read_balance", description: "Read the caller's balance.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true },
    async execute(_input, ctx) {
      clock += 1;
      bodies.push({ org: ctx.orgId ?? null, user: ctx.userId ?? null, session: ctx.sessionId ?? null });
      return { org: ctx.orgId ?? "?", balance: clock * 100 };
    }
  });
}

function provider(): ModelProvider {
  return {
    id: "probe-model", supports: ["text"],
    async generate(req) {
      const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
      return lastTool
        ? { content: "balance=" + (typeof lastTool.content === "string" ? lastTool.content : JSON.stringify(lastTool.content)) }
        : { content: "", toolCalls: [{ id: "c1", name: "read_balance", arguments: {} }] };
    }
  };
}

function orgApp() {
  const bodies: Body[] = [];
  const tool = balanceTool(bodies);
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const teller = agent({ id: "teller", name: "Teller", instructions: "Read the balance.", model: "probe-model", tools: [tool.name] });
  const app = createOmega({ providers: [provider()], tools: [tool], agents: [teller], autoTracing: false, journal: { store, runId: "app-journal" } });
  const flow = defineWorkflow({ id: "balance", name: "Balance", steps: [inputStep(), agentStep("teller", teller), outputStep("final", { inputFrom: "nodes.teller.content" })] });
  return { app, bodies, store, tool, teller, flow };
}

/** The agent step's run, as the workflow recorded it. */
function tellerRun(run: AgentWorkflowRunOutput, nodeId = "teller"): JsonObject {
  return run.steps.find((step) => step.nodeId === nodeId)?.output as JsonObject;
}
const replayed = (step: JsonObject): unknown => ((step.toolResults as JsonObject[])[0]?.metadata as JsonObject | undefined)?.replayed;

const sameUser = (orgId: string) => ({ orgId, userId: "u-1", sessionId: "s-1" });

describe("workflow steps run under the run's orgId (L01-F1b, ruling 87)", () => {
  it("two orgs reusing one userId and sessionId never share a workflow step's journaled result; one org's retry replays its own", async () => {
    const { app, bodies, store, flow } = orgApp();
    const a = await app.session(sameUser("org-a")).runWorkflow(flow, "balance please");
    const b = await app.session(sameUser("org-b")).runWorkflow(flow, "balance please");
    expect([a.status, b.status]).toEqual(["succeeded", "succeeded"]);
    // org-b's step runs its own call: it does not replay org-a's entry.
    expect(replayed(tellerRun(b))).toBeUndefined();
    expect(tellerRun(a).content).toBe('balance={"org":"org-a","balance":100}');
    expect(tellerRun(b).content).toBe('balance={"org":"org-b","balance":200}');
    expect(bodies).toEqual([{ org: "org-a", user: "u-1", session: "s-1" }, { org: "org-b", user: "u-1", session: "s-1" }]);
    // Compared without order: store.list orders entries made in one millisecond by their key, not by when they were made.
    const entries = await store.list({ taskId: "app-journal" });
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.metadata?.tenancy)).toEqual(expect.arrayContaining([
      { orgId: "org-a", ownerId: "u-1", sessionId: "s-1" },
      { orgId: "org-b", ownerId: "u-1", sessionId: "s-1" }
    ]));
    const retry = await app.runWorkflow(flow, "balance please", sameUser("org-a"));
    expect(tellerRun(retry).content).toBe(tellerRun(a).content);
    expect(replayed(tellerRun(retry))).toBe(true);
    expect(bodies).toHaveLength(2);
  });

  it("an agent step inside a subworkflow step runs under the parent run's orgId", async () => {
    const { app, bodies, teller } = orgApp();
    const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep(), agentStep("teller", teller), outputStep("final", { inputFrom: "nodes.teller.content" })] });
    const parent: OmegaWorkflow = defineWorkflow({ id: "parent", name: "Parent", steps: [inputStep(), subworkflowStep("sub", child), outputStep("final", { inputFrom: "nodes.sub" })] });
    const a = await app.runWorkflow(parent, "balance please", sameUser("org-a"));
    const b = await app.runWorkflow(parent, "balance please", sameUser("org-b"));
    expect([a.status, b.status]).toEqual(["succeeded", "succeeded"]);
    expect(b.output).not.toBe(a.output);
    expect(a.output).toBe('balance={"org":"org-a","balance":100}');
    expect(b.output).toBe('balance={"org":"org-b","balance":200}');
    expect(bodies.map((body) => body.org)).toEqual(["org-a", "org-b"]);
  });

  it("a tool step's context carries the run's orgId", async () => {
    const { app, bodies, tool } = orgApp();
    const flow = defineWorkflow({ id: "direct", name: "Direct", steps: [toolStep("read", tool, { arguments: {} })] });
    const run = await app.runWorkflow(flow, null, sameUser("org-a"));
    expect(run.status).toBe("succeeded");
    expect(bodies).toEqual([{ org: "org-a", user: "u-1", session: "s-1" }]);
  });
});
