import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryMemoryStore, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

// The `omega init` enterprise template's agent (core builder.ts): memory on, scopes user, agent and workspace, and
// both conversation turns written. A Studio thread run names no user, so the runtime writes both turns to the agent
// scope (runtime.ts automaticConversationWriteScope), and the step's output counts them as memoriesWritten: 2.
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-memory-agent-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new InMemoryMemoryStore();
  const model = functionModel({ id: "memory-echo-deterministic", respond: async () => "Hello there." });
  const greeter = agent({ id: "greeter", name: "Greeter", model: model.id, instructions: "Greet.",
    memory: { enabled: true, scopes: ["user", "agent", "workspace"], topK: 8, writeUserMessages: true, writeAssistantMessages: true } });
  const definition = defineWorkflow({ id: "greeter-workflow", name: "Greeter Workflow", steps: [inputStep("input"), agentStep("greet", greeter), outputStep("output")],
    edges: [workflowEdge("input", "greet"), workflowEdge("greet", "output")] });
  const app = createOmega({ providers: [model], memory, trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "greeter", kind: "workflow", label: "Greeter", source: { module: "./greeter.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, definition: definition as never, app: app as never } }
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: { name: "memory-agent-test", root: dir, source: "manifest", secretValues: [], entries: [entry] }, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { memory, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

describe("a workflow run's Memory lists what its agent steps wrote", () => {
  it("lists the agent-scope records the run's agent step wrote for this conversation", async () => {
    const { client, memory } = await start();
    const thread = await client.createThread({ entryId: "greeter" });
    const run = await client.runOnThread(thread.id, { input: "hello from greeter" });
    expect(run.status).toBe("succeeded");
    const written = (await memory.list()).filter((record) => record.metadata?.runId !== undefined);
    expect(written.map((record) => record.scope)).toEqual(["agent", "agent"]);
    expect(written.every((record) => record.agentId === "greeter" && record.sessionId === thread.id)).toBe(true);
    const listed = await client.getRunMemory(run.id);
    expect(listed.available && listed.records.map((record) => record.id).sort()).toEqual(written.map((record) => record.id).sort());
    expect(listed.available && listed.records.every((record) => record.scope === "agent")).toBe(true);
  });

  it("keeps another conversation's agent-scope records out of this run's Memory", async () => {
    const { client, memory } = await start();
    const first = await client.runOnThread((await client.createThread({ entryId: "greeter" })).id, { input: "first conversation" });
    const second = await client.runOnThread((await client.createThread({ entryId: "greeter" })).id, { input: "second conversation" });
    expect((await memory.list()).filter((record) => record.scope === "agent")).toHaveLength(4);
    for (const selected of [first, second]) {
      const listed = await client.getRunMemory(selected.id);
      expect(listed.available && listed.records).toHaveLength(2);
    }
  });

  it("marks those records read-only: this run's edits act for the conversation, not the agent", async () => {
    const { client } = await start();
    const thread = await client.createThread({ entryId: "greeter" });
    const run = await client.runOnThread(thread.id, { input: "hello from greeter" });
    const listed = await client.getRunMemory(run.id);
    expect(listed.available && listed.records.length).toBe(2);
    expect(listed.available && listed.records.every((record) => record.changeable === false)).toBe(true);
  });
});
