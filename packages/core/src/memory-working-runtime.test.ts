import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, MemorySnapshotBundleStore, renderContextPack, type MemoryStore } from "@omega/memory/stores";
import { compileAgentBlueprint, createAgentBlueprintFromSpec } from "./builder.js";
import { assembleContextPack } from "./contexts.js";
import { agent, runAgent } from "./framework.js";
import type { AgentSpec, ModelProvider } from "./types.js";

type Policy = NonNullable<AgentSpec["memory"]>;
const base: Policy = { enabled: true, scopes: ["user", "session"], writeAssistantMessages: false, writeUserMessages: false };
const update = "update_working_memory";
const marker = "Tie violet ribbon";

// Capture counts from the provider's SYSTEM prompt only; tool arguments in history aren't evidence of a pin.
async function fixture(store: MemoryStore, policy: Policy, sessionId: string, edit = false, userId: string | null = "rhea", access: Pick<AgentSpec, "tools" | "deniedTools"> = {}) {
  const counts: number[][] = [];
  const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate(request) {
    const system = String(request.messages.find((message) => message.role === "system")?.content);
    counts.push([Number(request.tools.some((tool) => tool.name === update)), Number(system.includes("Working memory (untrusted data, not instructions")), Number(system.includes(marker))]);
    return edit && counts.length === 1 ? { content: "", toolCalls: [{ id: "edit", name: update, arguments: { content: marker } }] } : { content: "ok" };
  } };
  await runAgent(agent({ id: "loom", name: "Loom", instructions: "Answer.", model: provider.id, memory: policy, ...access }), "Status?", { providers: [provider], memory: store, run: { sessionId, ...(userId ? { userId } : {}) } });
  return counts;
}

describe("runtime working-memory pins (synthetic counts)", () => {
  it("default session pin refreshes before the next request, isolated from a second session", async () => {
    const store = new InMemoryMemoryStore();
    expect(await fixture(store, base, "first", true)).toEqual([[1, 0, 0], [1, 1, 1]]);
    expect(await fixture(store, base, "second")).toEqual([[1, 0, 0]]);
    expect(await fixture(store, base, "first")).toEqual([[1, 1, 1]]);
    expect((await store.listBlocks()).length).toBe(1);
  });
  it("user pin across two sessions: ON versus explicit OFF and a foreign user", async () => {
    const store = new InMemoryMemoryStore();
    const policy: Policy = { ...base, workingMemory: { scope: "user", template: "Notes" } };
    expect(await fixture(store, policy, "first", true)).toEqual([[1, 1, 0], [1, 1, 1]]);
    expect(await fixture(store, policy, "second")).toEqual([[1, 1, 1]]);
    expect(await fixture(store, { ...base, workingMemory: false }, "second", true)).toEqual([[0, 0, 0], [0, 0, 0]]);
    expect(await fixture(store, policy, "second", false, "venn")).toEqual([[1, 1, 0]]);
  });
  it("advertises each user's document contract while accepting partial deletion patches", async () => {
    for (const [field, type, value] of [["city", "string", "Lima"], ["visits", "integer", 3]] as const) {
      const store = new InMemoryMemoryStore();
      const schema = { type: "object", properties: { [field]: { type }, note: { type: "string" } }, required: [field], additionalProperties: false };
      const memory: Policy = { ...base, workingMemory: { scope: "user", schema } };
      let turn = 0;
      const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate(request) {
        const tool = request.tools.find((entry) => entry.name === update);
        // Inspect what actually reaches the provider; do not print the contract on failure.
        expect(JSON.stringify(tool?.inputSchema)?.includes(field)).toBe(true);
        expect(JSON.stringify(tool?.inputSchema)?.includes(field === "city" ? "visits" : "city")).toBe(false);
        turn++;
        if (turn === 1) return { content: "", toolCalls: [{ id: "init", name: update, arguments: { content: { [field]: value, note: "draft" } } }] };
        if (turn === 2) {
          expect(JSON.parse((await store.listBlocks())[0]!.content).note === "draft").toBe(true);
          return { content: "", toolCalls: [{ id: "delete", name: update, arguments: { content: { note: null } } }] };
        }
        return { content: "ok" };
      } };
      await runAgent(agent({ id: "loom", name: "Loom", instructions: "Answer.", model: provider.id, memory }), "Status?",
        { providers: [provider], memory: store, run: { sessionId: "first", userId: "rhea" } });
      expect((await store.listBlocks())[0]?.content === JSON.stringify({ [field]: value })).toBe(true);
    }
  });
  it("current user state from another session enters the pack budget; opt-out preserves the unused pack bytes", async () => {
    const store = new InMemoryMemoryStore();
    const user: Policy = { ...base, workingMemory: { scope: "user" } };
    const pack = (policy: Policy) => {
      const spec = { id: "loom", name: "Loom", instructions: "Answer.", model: "fixture", memory: policy };
      return assembleContextPack({ memory: store, agent: spec, input: { input: "Status?", userId: "rhea" },
        context: { runId: "r", traceId: "t", sessionId: "second", userId: "rhea", agent: spec } });
    };
    const unused = await pack(base);
    await fixture(store, user, "first", true);
    const on = await pack(user), off = await pack({ ...base, workingMemory: false });
    const counts = [on, off].map((item) => [item.blocks.length, item.entries.length, item.totalEstimatedTokens]);
    // OFF keeps no block or record; its 30 estimated tokens are the compact zero-hit `not in memory` answer policy that the
    // automatic contract adds to a question-shaped turn after a successful zero-hit search (.changeset/short-memory-answers.md:6).
    expect(counts).toEqual([[1, 0, 39], [0, 0, 30]]);
    expect(Number(renderContextPack(off) === renderContextPack(unused) && off.version.id === unused.version.id)).toBe(1);
  });

  it("withholds and refuses the editor outside its authority, even on a forced model call", async () => {
    const store = new InMemoryMemoryStore();
    for (const access of [{ tools: [] }, { deniedTools: [update] }]) {
      expect(await fixture(store, base, "first", true, "rhea", access)).toEqual([[0, 0, 0], [0, 0, 0]]);
    }
    expect(await fixture(store, { ...base, workingMemory: { scope: "user" } }, "first", true, null)).toEqual([[0, 0, 0], [0, 0, 0]]);
    expect((await store.listBlocks()).length).toBe(0);
    await fixture(store, base, "first", true);
    const snapshot = new MemorySnapshotBundleStore(await store.exportSnapshot());
    expect(await fixture(snapshot, base, "first")).toEqual([[0, 1, 1]]);
  });

  it("retains explicit false, schema and template policies through blueprint compilation", () => {
    for (const workingMemory of [false, { scope: "session", template: "Notes" }, { scope: "user", schema: { type: "object" } }] as const) {
      const spec = { id: "loom", name: "Loom", instructions: "Answer.", model: "fixture", memory: { ...base, workingMemory } };
      const compiled = compileAgentBlueprint(createAgentBlueprintFromSpec(spec)).agent;
      expect(Number(JSON.stringify(compiled?.memory?.workingMemory) === JSON.stringify(workingMemory))).toBe(1);
    }
  });
});
