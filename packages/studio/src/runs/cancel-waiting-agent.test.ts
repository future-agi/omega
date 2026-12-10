// Production HTTP routes, SQLite run store, and the real Omega Agents adapter/harness.
// All models are deterministic function models; no provider credentials or external network are used.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, workflowRunClaimId, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { app as reviewApp, workflow as review } from "../../fixtures/studio-fixture/entries/review-gate.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "studio-cancel-waiting-agent-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function startAgent(root: string) {
  const entry = omegaAgentEntry({ id: "guarded", name: "Guarded", create: () => createOmegaAgent({
    workspaceRoot: root, durableApprovals: true,
    provider: functionModel({ id: "cancel-guarded-scripted", stream: true, respond(request) {
      return request.messages.some((message) => message.role === "tool") ? "I can continue without that edit." : { toolCalls: [
        { id: "guarded-edit", name: "workspace_edit", arguments: { path: "counter.txt", oldText: "counter:", newText: "counter:1" } }
      ] };
    } })
  }) });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ devStore, project: {
    root, name: "Cancel waiting agent", source: "manifest", secretValues: [], entries: [
      { id: "guarded", kind: "omega-agent", label: "Guarded", source: { module: "guarded.ts", export: "guarded" }, body: omegaAgentEntryKind.load(entry) }
    ]
  } });
  cleanups.push(() => server.close());
  return { devStore, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

describe("cancelling a waiting Omega Agents approval", () => {
  it("returns 409 with Reject guidance, preserves the pending decision, and lets the conversation continue after Reject", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "counter.txt"), "counter:");
    const { client, devStore } = await startAgent(root);
    const thread = await client.createThread({ entryId: "guarded" });
    const waiting = await client.sendChatMessage(thread.id, { message: "Edit the counter" });
    expect(waiting.status).toBe("waiting");
    const before = await listInterrupts(client, { runId: waiting.id });
    expect(before.interrupts).toHaveLength(1);
    const approval = before.interrupts[0]!;
    expect(approval).toMatchObject({ kind: "approval", status: "pending" });
    const record = await devStore.runs.get(waiting.id);
    expect(record).toBeDefined();
    expect(workflowRunClaimId(record!)).toBeUndefined();

    // The public default action is interrupt, not rollback. At the base this succeeds,
    // permanently claims the core record, and withdraws the only harness continuation.
    await expect(client.cancel(waiting.id)).rejects.toMatchObject({
      status: 409, code: "run_not_cancellable", message: expect.stringMatching(/Reject.*DECISION/)
    });
    expect((await client.getRun(waiting.id)).status).toBe("waiting");
    expect(devStore.index.get(waiting.id)?.status).toBe("waiting");
    expect(await devStore.runs.get(waiting.id)).toEqual(record);
    expect((await listInterrupts(client, { runId: waiting.id })).interrupts).toEqual(before.interrupts);
    await expect(client.sendChatMessage(thread.id, { message: "Not until the decision is made" })).rejects.toMatchObject({
      status: 409, code: "thread_busy"
    });

    const resolved = await resolveInterrupt(client, approval.id, { decision: "reject", reason: "Keep the file unchanged" });
    expect(resolved.interrupt).toMatchObject({ id: approval.id, status: "resolved", resolution: { decision: "reject" } });
    expect((await client.join(waiting.id)).status).toBe("succeeded");
    expect(await readFile(path.join(root, "counter.txt"), "utf8")).toBe("counter:");
    const next = await client.sendChatMessage(thread.id, { message: "Continue our conversation" });
    expect(next).toMatchObject({ status: "succeeded", threadId: thread.id });
    expect((await client.chat(thread.id)).transcript).toHaveLength(4);
  }, 30_000);

  it("still cancels a waiting non-agent workflow and holds its waiting record", async () => {
    const root = await workspace();
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    cleanups.push(() => devStore.close());
    const server = await startStudioServer({ devStore, fixture: { workflow: review.workflow, app: reviewApp, definition: review } });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const waiting = await client.run({ input: { note: "Review this" } });
    expect(waiting.status).toBe("waiting");
    const approval = (await listInterrupts(client, { runId: waiting.id })).interrupts[0]!;
    expect(approval.status).toBe("pending");
    expect((await client.cancel(waiting.id)).status).toBe("cancelled");
    expect((await client.getRun(waiting.id)).status).toBe("cancelled");
    expect(workflowRunClaimId((await devStore.runs.get(waiting.id))!)).toBeDefined();
    await listInterrupts(client, { runId: waiting.id });
    await expect(resolveInterrupt(client, approval.id, { decision: "reject", reason: "Already cancelled" })).rejects.toMatchObject({ status: 409 });
  });

  it("still cancels a running run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const drafting = new Promise<void>((resolve) => { started = resolve; });
    const model = functionModel({ id: "cancel-running-scripted", respond: async () => { started(); await gate; return "Draft"; } });
    const workflow: AgentWorkflow = {
      id: "draft", name: "Draft", entryNodeIds: ["input"],
      nodes: [{ id: "input", kind: "input" }, { id: "draft", kind: "agent", config: { agentId: "drafter" } }],
      edges: [{ id: "input-draft", source: "input", target: "draft" }]
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
    const server = await startStudioServer({ store: new InMemoryWorkflowRunStore(), fixture: { workflow, runnerOptions: {
      runtime, agents: [{ id: "drafter", name: "Drafter", model: model.id, instructions: "Draft", tools: [] }]
    } } });
    cleanups.push(async () => { release(); await server.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const run = await client.run({ input: "Write a draft" }, { background: true });
    await drafting;
    expect((await client.getRun(run.id)).status).toBe("running");
    expect((await client.cancel(run.id)).status).toBe("cancelled");
    expect((await client.getRun(run.id)).status).toBe("cancelled");
  });
});
