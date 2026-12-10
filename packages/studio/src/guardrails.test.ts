import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, defineWorkflow, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, secretsCheck, type AgentWorkflow } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });
const secret = "sk-" + "abcdefghijklmnopqrstuvwxyz012345";
const post = (server: StudioServerHandle, route: string, body: unknown) => fetch(server.url + route, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});

describe("Studio uses core carried guardrail preparation", () => {
  it.each(["spec", "inline", "runtime"] as const)("blocks before the model on run and fresh-runtime resume (%s)", async (mode) => {
    const model = scriptedModel({ id: "guarded-model", turns: ["Must not be called"] });
    const guarded = agent({ id: "keeper", name: "Keeper", model: model.id, instructions: "Help", guardrails: [
      { id: "no-secrets", description: "Block credentials", severity: "block", stages: ["input"], check: secretsCheck() }
    ] });
    const spec = mode === "runtime" ? JSON.parse(JSON.stringify(guarded.spec)) : guarded.spec;
    const built = defineWorkflow({ name: "Guarded", steps: [agentStep("answer", spec, { inline: mode === "inline" })] });
    const store = new InMemoryWorkflowRunStore();
    const start = async (workflow: AgentWorkflow) => {
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), ...(mode === "runtime" ? {
        guardrailChecks: [{ id: "no-secrets", stages: ["input"], check: secretsCheck() }]
      } : {}) });
      const agents = built.agents.map((candidate) => {
        if ("spec" in candidate) throw new Error("Expected workflow agent specs");
        return candidate;
      });
      const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow, runnerOptions: { runtime, agents } } });
      handles.push(server);
      return server;
    };
    const direct = await start(built.workflow);
    const blocked = await post(direct, "/studio/v1/runs", { input: `key ${secret}` }).then((r) => r.json());
    expect(blocked.status).toBe("refused");
    expect(JSON.stringify(blocked.output)).toContain('no-secrets');
    expect(model.calls).toBe(0);
    const waitingFlow: AgentWorkflow = { ...built.workflow, entryNodeIds: ["review"], nodes: [
      { id: "review", kind: "approval", config: { approvalId: "release" } }, ...built.workflow.nodes
    ], edges: [{ id: "review-answer", source: "review", target: "answer" }, ...built.workflow.edges] };
    const first = await start(waitingFlow);
    const parked = await post(first, "/studio/v1/runs", { input: `key ${secret}` }).then((r) => r.json());
    expect(parked.status).toBe("waiting");
    await first.close();
    const fresh = await start(waitingFlow);
    const response = await post(fresh, `/studio/v1/runs/${parked.id}/resume`, {
      checkpointId: parked.checkpoints.at(-1).id, approval: { nodeId: "review", approved: true }
    });
    expect(response.status).toBe(200);
    const resumed = await response.json();
    expect(resumed.status).toBe("failed");
    expect(JSON.stringify(resumed.output)).toContain('no-secrets');
    expect(model.calls).toBe(0);
  });
});
