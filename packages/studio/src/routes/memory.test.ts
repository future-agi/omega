import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryMemoryStore, InMemoryTraceSink, inputStep, outputStep, tool, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(exposeMemory = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-memory-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new InMemoryMemoryStore();
  const remember = tool({
    name: "remember", description: "Remember a conversation preference.", inputSchema: {},
    execute: async (_input, context) => {
      const saved = await context.remember({
        scope: "session", sessionId: context.sessionId,
        ...(context.userId === undefined ? {} : { ownerId: context.userId }),
        ...(context.workspaceId === undefined ? {} : { workspaceId: context.workspaceId }),
        content: "Prefers concise answers", tags: ["preference"], importance: 0.8, metadata: { source: "tool" }
      });
      return { saved: saved.id };
    }
  });
  const model = functionModel({ id: "memory-scripted-deterministic", respond: async (request) =>
    request.messages.some((message) => message.role === "tool") ? "Remembered." :
      { content: "", toolCalls: [{ id: "remember-call", name: "remember", arguments: {} }] }
  });
  const helper = agent({ id: "memory-helper", name: "Helper", model: model.id, instructions: "Remember.", tools: [remember], memory: false });
  const definition = defineWorkflow({ id: "memory-workflow", name: "Memory", steps: [inputStep("input"), agentStep("remember", helper), outputStep("output")],
    edges: [workflowEdge("input", "remember"), workflowEdge("remember", "output")] });
  const app = createOmega({ providers: [model], memory, trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "native", kind: "workflow", label: "Native", source: { module: "./memory.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: {
      workflow: definition.workflow, definition: definition as never,
      app: (exposeMemory ? app : { runWorkflow: app.runWorkflow.bind(app), resumeWorkflow: app.resumeWorkflow.bind(app) }) as never
    } }
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: { name: "memory-test", root: dir, source: "manifest", secretValues: [], entries: [entry] }, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { memory, server, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function run(client: StudioClient, sessionId?: string) {
  const thread = await client.createThread({ entryId: "native" });
  const result = await client.runOnThread(thread.id, { input: "Remember my preference", userId: "reader", workspaceId: "workspace", ...(sessionId === undefined ? {} : { sessionId }) });
  expect(result.status).toBe("succeeded");
  return { thread, run: result };
}

describe("GET run memory through the in-process Studio server", () => {
  it("lists records written by the selected native runtime using the thread session fallback", async () => {
    const { client, memory } = await start();
    const selected = await run(client);
    const saved = (await memory.list("session", { identity: { sessionId: selected.thread.id, ownerId: "reader", workspaceId: "workspace" } }))[0]!;
    expect(saved.content).toBe("Prefers concise answers");
    expect(await client.getRunMemory(selected.run.id)).toEqual({ available: true, writableScopes: ["session", "user", "workspace"], records: [{
      id: saved.id, scope: "session", content: saved.content, tags: ["preference"], createdAt: saved.createdAt, metadata: saved.metadata,
      changeable: true, shared: false
    }] });
  });

  it("uses the stored session override and excludes other owners workspaces and sessions even for an unfiltered store", async () => {
    const { client, memory } = await start();
    const selected = await run(client, "explicit-session");
    const saved = (await memory.list("session", { identity: { sessionId: "explicit-session", ownerId: "reader", workspaceId: "workspace" } }))[0]!;
    const records = [saved, ...[
      { sessionId: selected.thread.id }, { sessionId: "other-session" }, { ownerId: "other-user" }, { workspaceId: "other-workspace" }
    ].map((identity, index) => ({ ...saved, ...identity, id: `foreign-${index}`, content: "Not this conversation" }))];
    vi.spyOn(memory, "list").mockResolvedValue(records);
    const response = await client.getRunMemory(selected.run.id);
    expect(response.available && response.records.map((record) => record.id)).toEqual([saved.id]);
  });

  it("returns unavailable for an opaque app without runtime memory instead of treating the run database as memory", async () => {
    const { client } = await start(false);
    const selected = await run(client);
    expect(await client.getRunMemory(selected.run.id)).toEqual({ available: false, reason: "This entry does not expose its memory store here." });
  });

  it("returns 404 for a missing run", async () => {
    const { client } = await start();
    await expect(client.getRunMemory("missing-run")).rejects.toMatchObject({ status: 404 });
  });

  it("returns an available empty list when the runtime store has no visible records", async () => {
    const { client, memory } = await start();
    const selected = await run(client);
    vi.spyOn(memory, "list").mockResolvedValue([]);
    expect(await client.getRunMemory(selected.run.id)).toEqual({ available: true, writableScopes: ["session", "user", "workspace"], records: [] });
  });

  it("caps current records at 200 newest first without mutating the store", async () => {
    const { client, memory } = await start();
    const selected = await run(client);
    const records = Array.from({ length: 205 }, (_, index) => ({
      id: `record-${index}`, scope: "session" as const, sessionId: selected.thread.id, ownerId: "reader",
      content: `Fact ${index}`, tags: [], importance: 0.5,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(), updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    }));
    vi.spyOn(memory, "list").mockResolvedValue(records);
    const response = await client.getRunMemory(selected.run.id);
    expect(response.available && response.records.map((record) => record.id)).toEqual(Array.from({ length: 200 }, (_, index) => `record-${204 - index}`));
    expect(records[0]!.id).toBe("record-0");
    expect(records).toHaveLength(205);
  });

  it.each(["string", "array"])("hides a superseded memory before returning the listing (%s link)", async (shape) => {
    const { client, memory } = await start();
    const selected = await run(client), [original] = await memory.list();
    const replacement = await memory.put({ ...original!, content: "Updated preference",
      metadata: { supersedes: shape === "string" ? original!.id : [original!.id] } });
    const listed = await client.getRunMemory(selected.run.id);
    expect(listed.available && listed.records.map((item) => item.id)).toEqual([replacement.id]);
    expect(await memory.list()).toHaveLength(2);
  });

  it("filters supersession chains before sorting and the 200 cap without mutating the store", async () => {
    const { client, memory } = await start();
    const selected = await run(client), [original] = await memory.list();
    const records = Array.from({ length: 205 }, (_, index) => ({ ...original!, id: `record-${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      metadata: index === 0 ? { supersedes: ["record-200", "record-201", "record-202", "record-203"] } :
        index === 200 ? { supersedes: "record-204" } : {} }));
    vi.spyOn(memory, "list").mockResolvedValue(records);
    const listed = await client.getRunMemory(selected.run.id);
    expect(listed.available && listed.records.map((item) => item.id)).toEqual(Array.from({ length: 200 }, (_, index) => `record-${199 - index}`));
    expect(records[0]!.id).toBe("record-0"); expect(records).toHaveLength(205);
  });

  it("does not let an invisible org's supersession hide a visible record and ignores malformed links", async () => {
    const { client, memory } = await start();
    const selected = await run(client), [original] = await memory.list();
    const foreign = { ...original!, id: "foreign", orgId: "other-org", content: "Foreign edit", metadata: { supersedes: [original!.id] } };
    const invalid = { ...original!, id: "unrelated", content: "Unrelated", metadata: { supersedes: 123 } };
    vi.spyOn(memory, "list").mockResolvedValue([original!, foreign, invalid]);
    const listed = await client.getRunMemory(selected.run.id);
    expect(listed.available && listed.records.map((item) => item.id).sort()).toEqual([original!.id, invalid.id].sort());
  });

  it("uses the existing authenticated HTTP boundary", async () => {
    const { client, server } = await start();
    const selected = await run(client);
    const response = await fetch(`${server.url}/studio/v1/runs/${selected.run.id}/memory`);
    expect(response.status).toBe(401);
  });
});
