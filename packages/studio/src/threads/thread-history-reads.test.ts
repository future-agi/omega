// A thread's history reads each run once for its chat turns: the cost grows with the number of runs, not with its square.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { readRunView } from "./run-views.js";

vi.mock("./run-views.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run-views.js")>();
  return { ...actual, readRunView: vi.fn(actual.readRunView) };
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const loose = <T,>(value: unknown): T => value as T;

function chatEntry(): StudioProjectEntry {
  const model = functionModel({ id: "history-reads-scripted", respond: async () => "answer" });
  const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Answer.", memory: false });
  const definition = defineWorkflow({
    id: "chat", name: "Chat", steps: [inputStep("input"), agentStep("helper", helper), outputStep("final")],
    edges: [workflowEdge("input", "helper"), workflowEdge("helper", "final")]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "chat", kind: "workflow", label: "chat", source: { module: "./entries/chat.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: loose(app), definition: loose(definition) } }
  };
}

describe("thread history", () => {
  it("reads every run's view a bounded number of times, however many runs the thread has", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-history-reads-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const project: StudioProject = { name: "history-reads", root: dir, source: "manifest", secretValues: [], entries: [chatEntry()] };
    const server = await startStudioServer({ project, devStore });
    cleanups.push(async () => { await server.close(); devStore.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const thread = await client.createThread({ entryId: "chat" });
    const runs = 8;
    for (let index = 0; index < runs; index += 1) await client.runOnThread(thread.id, { input: `turn ${index}` });
    vi.mocked(readRunView).mockClear();
    const page = await client.send<{ items: unknown[] }>("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}/history?limit=200`);
    expect(page.items.length).toBeGreaterThan(runs);
    expect(vi.mocked(readRunView).mock.calls.length).toBeLessThanOrEqual(2 * runs + 2);
  }, 60_000);
});
