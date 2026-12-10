// Automatic conversation writes honour the agent's memory scopes (known issue "Automatic memory writes always go to
// the session scope"), and a run's own memory calls act as that run (known issue "list() and delete() act for every
// tenant unless you pass an identity").
import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { OmegaRuntime, ProviderRegistry, type AgentSpec, type MemoryPolicy, type ModelProvider } from "./index.js";
import { retractAutomaticConversationMemoryRecord } from "./runtime.js";


const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() { return { content: "Done." }; } };

async function written(memory: Partial<MemoryPolicy>, run: { userId?: string; orgId?: string; workspaceId?: string } = {}) {
  const store = new InMemoryMemoryStore();
  const agent: AgentSpec = {
    id: "assistant", name: "Assistant", instructions: "Answer.", model: "scripted",
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true, ...memory } as MemoryPolicy
  };
  await new OmegaRuntime({ memory: store, providers: new ProviderRegistry().register(provider), contextCapture: "off", autoTracing: false })
    .run(agent, { input: "Remember the launch date.", ...run });
  return (await store.list(undefined, { allTenants: true })).map((record) => record.scope).sort();
}

describe("automatic conversation writes go where the agent's memory policy reads", () => {
  it("writes to the user scope when the agent recalls user and agent scopes and the run has a user", async () => {
    expect(await written({ scopes: ["user", "agent"] }, { userId: "u1" })).toEqual(["user", "user"]);
  });
  it("writes to the agent scope when the policy has no session or user scope", async () => {
    expect(await written({ scopes: ["agent", "workspace"] }, { userId: "u1" })).toEqual(["agent", "agent"]);
  });
  it("an own writeScope wins when the run carries its id", async () => {
    expect(await written({ scopes: ["session"], writeScope: "workspace" }, { workspaceId: "w1" })).toEqual(["workspace", "workspace"]);
  });
  it("a writeScope whose id the run lacks falls back to the derived scope", async () => {
    expect(await written({ scopes: ["user"], writeScope: "workspace" }, { userId: "u1" })).toEqual(["user", "user"]);
  });
  it("control: session when the policy names session, or nothing narrow is reachable", async () => {
    expect(await written({ scopes: ["session", "user"] }, { userId: "u1" })).toEqual(["session", "session"]);
    expect(await written({ scopes: ["workspace", "org"] }, { userId: "u1", workspaceId: "w1", orgId: "o1" })).toEqual(["session", "session"]);
    expect(await written({ scopes: ["user"] })).toEqual(["session", "session"]);
  });
  it("an inherited writeScope is not read", async () => {
    const inherited = Object.create({ writeScope: "global" }) as Partial<MemoryPolicy>;
    Object.assign(inherited, { scopes: ["session"] });
    expect(await written(inherited, {})).toEqual(["session", "session"]);
  });
});

describe("a run's own memory calls act as that run", () => {
  it("retracting a conversation write deletes it as its own identity, not as an administrator", async () => {
    const store = new InMemoryMemoryStore();
    const saved = await store.put({ scope: "user", ownerId: "u1", orgId: "o1", content: "hello", tags: [], importance: 0.3 });
    const remove = vi.spyOn(store, "delete");
    await retractAutomaticConversationMemoryRecord({
      memory: store, trace: { record: async () => {} } as never, traceId: "t", runId: "r", record: saved, reason: "test"
    });
    const options = remove.mock.calls[0]?.[1] as { identity?: { ownerId?: string; orgId?: string } } | undefined;
    expect(options?.identity).toMatchObject({ ownerId: "u1", orgId: "o1" });
  });
  it("retracts an owner-less session record, which no identity owns, by id", async () => {
    const store = new InMemoryMemoryStore();
    const saved = await store.put({ scope: "session", agentId: "a1", sessionId: "s1", content: "hello", tags: [], importance: 0.3 });
    await retractAutomaticConversationMemoryRecord({
      memory: store, trace: { record: async () => {} } as never, traceId: "t", runId: "r", record: saved, reason: "test"
    });
    expect(await store.list(undefined, { allTenants: true })).toEqual([]);
  });
  it("does not delete another tenant's record when the identity-scoped delete refuses", async () => {
    const store = new InMemoryMemoryStore();
    const saved = await store.put({ scope: "user", ownerId: "u1", orgId: "o1", content: "hello", tags: [], importance: 0.3 });
    await expect(retractAutomaticConversationMemoryRecord({
      memory: store, trace: { record: async () => {} } as never, traceId: "t", runId: "r",
      record: { ...saved, ownerId: "u2" }, reason: "test"
    })).rejects.toThrow(/Failed to retract/);
    expect(await store.list(undefined, { allTenants: true })).toHaveLength(1);
  });
});
