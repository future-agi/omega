import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec } from "./types.js";

const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const agentSpec = (memory: boolean): AgentSpec => ({
  id: "sweeper", name: "Sweeper", instructions: "Answer.", model: "sweep-model", tools: [], sandbox: { mode: "none" },
  memory: { enabled: memory, scopes: ["session"], writeUserMessages: true }
});
const put = (store: InMemoryMemoryStore, content: string) =>
  store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });

function setup(memoryMaintenance?: OmegaRuntimeOptions["memoryMaintenance"], store = new InMemoryMemoryStore()) {
  const trace = new InMemoryTraceSink();
  const model = scriptedModel({ id: "sweep-model", turns: ["one", "two", "three", "four"] });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), trace, memory: store,
    ...(memoryMaintenance === undefined ? {} : { memoryMaintenance })
  });
  return { runtime, store, trace };
}

describe("the runtime's automatic memory maintenance sweep", () => {
  it("evicts a due operational record after a run's automatic writes, and does not run twice inside the interval", async () => {
    const store = new InMemoryMemoryStore();
    const first = await put(store, "stale lesson one");
    let clock = Date.parse(first.updatedAt) + 60 * DAY;
    const { runtime, trace } = setup({ now: () => iso(clock), intervalMs: DAY }, store);

    const out = await runtime.run(agentSpec(true), { input: "hello", sessionId: "s1" });
    expect((await store.list()).map((r) => r.id)).not.toContain(first.id);
    expect(await store.listTombstones()).toMatchObject([{ id: first.id, reason: "decay-eviction" }]);
    expect(out.content).toBe("one");
    expect((await trace.list(out.traceId)).some((event) => event.kind === "memory.write.failed")).toBe(false);

    const second = await put(store, "stale lesson two");
    clock += 1000; // inside the interval
    await runtime.run(agentSpec(true), { input: "again", sessionId: "s1" });
    expect((await store.list()).map((r) => r.id)).toContain(second.id);

    clock += 2 * DAY; // past it
    await runtime.run(agentSpec(true), { input: "later", sessionId: "s1" });
    expect((await store.list()).map((r) => r.id)).not.toContain(second.id);
  });

  it("purges an expired tombstone through the same trigger", async () => {
    const store = new InMemoryMemoryStore({ tombstoneRetentionMs: DAY });
    const gone = await put(store, "tombstoned");
    await store.tombstone(gone.id, { reason: "t", now: () => iso(Date.parse(gone.updatedAt)) });
    const { runtime } = setup({ now: () => iso(Date.parse(gone.updatedAt) + 3 * DAY) }, store);
    await runtime.run(agentSpec(true), { input: "hello", sessionId: "s1" });
    expect(await store.listTombstones()).toEqual([]);
  });

  it("is off with memoryMaintenance: false and with decayEviction: false, and never runs for an agent with memory off", async () => {
    for (const option of [false as const, { decayEviction: false as const }]) {
      const store = new InMemoryMemoryStore();
      const stale = await put(store, "stale");
      const { runtime } = setup(option === false ? false : { ...option, now: () => iso(Date.parse(stale.updatedAt) + 60 * DAY) }, store);
      await runtime.run(agentSpec(true), { input: "hello", sessionId: "s1" });
      expect((await store.list()).map((r) => r.id)).toContain(stale.id);
    }
    const store = new InMemoryMemoryStore();
    const stale = await put(store, "stale");
    const { runtime } = setup({ now: () => iso(Date.parse(stale.updatedAt) + 60 * DAY) }, store);
    await runtime.run(agentSpec(false), { input: "hello", sessionId: "s1" });
    expect((await store.list()).map((r) => r.id)).toContain(stale.id);
  });

  it("a sweep failure never fails the run and is traced", async () => {
    const store = new InMemoryMemoryStore();
    const stale = await put(store, "stale");
    Object.defineProperty(store, "tombstone", { value: async () => { throw new Error("disk full"); } });
    const { runtime, trace } = setup({ now: () => iso(Date.parse(stale.updatedAt) + 60 * DAY) }, store);
    const out = await runtime.run(agentSpec(true), { input: "hello", sessionId: "s1" });
    expect(out.content).toBe("one");
    expect((await trace.list(out.traceId)).filter((event) => event.kind === "memory.write.failed")).toMatchObject([{ data: { operation: "maintenance", error: "disk full" } }]);
    expect((await store.list()).map((r) => r.id)).toContain(stale.id);
  });
});
