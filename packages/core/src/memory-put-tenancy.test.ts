/**
 * A `multi-tenant` store's `put` in core: a record
 * that names no `orgId` is refused with `MemoryScopeError` (`MEMORY_SCOPE`, `operation: "put"`) before the store writes, on
 * `SqliteMemoryStore` and `VertexVectorSearchMemoryStore`; `"single-org"` writes it as before. In an agent run the refusal
 * never crashes the run: it is traced as `memory.write.failed` (scope and message, like a recall's `recallError`) and the run
 * goes on without that write. `memory_remember` answers with the refusal, an automatic conversation write is skipped, and a
 * learning promotion (whose record names only the agent) is skipped with its item left unpromoted.
 *
 * Red at 060874e12: each of these writes was stored.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { InMemoryMemoryStore, type MemoryStore, type MemoryTenancy } from "@omega/memory/stores";
import { agent, runAgent } from "./framework.js";
import { InMemoryLearningStore, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, type AgentSpec } from "./index.js";
import { memoryTools } from "./memory-tools.js";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-put-tenancy-"));
  dirs.push(dir);
  return join(dir, name);
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["put-tenancy"], importance: 0.5 };
const putRefusal = { name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" };
const REFUSAL_TEXT = "A put in a multi-tenant memory store writes one organization's record";
const NO_ORG: ReadonlyArray<readonly [string, RecordInput]> = [
  ["a global record", { ...base, scope: "global", content: "a global note" }],
  ["a user record", { ...base, scope: "user", ownerId: "ada", content: "a user note" }],
  ["an agent record", { ...base, scope: "agent", agentId: "bot", content: "an agent note" }],
  ['a user record with orgId ""', { ...base, scope: "user", ownerId: "ada", orgId: "", content: "a user note" }],
  ["a session record with orgId null", { ...base, scope: "session", sessionId: "s1", ownerId: "ada", orgId: null, content: "a session note" } as unknown as RecordInput]
];

interface Opener {
  readonly name: string;
  open(tenancy?: MemoryTenancy): Promise<MemoryStore>;
}
const OPENERS: readonly Opener[] = [
  { name: "SqliteMemoryStore", open: async (tenancy) => SqliteMemoryStore.open(scratchFile("memory.db"), tenancy === undefined ? {} : { tenancy }) },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
    async open(tenancy) {
      const fake = createVertexVectorSearchFakeService();
      return VertexVectorSearchMemoryStore.open({
        indexName: fake.indexName,
        endpointName: fake.endpointName,
        deployedIndexId: fake.deployedIndexId,
        queryBaseUrl: fake.queryBaseUrl,
        vectorDimensions: fake.dimensions,
        transport: fake.transport,
        embedder: null,
        ...(tenancy === undefined ? {} : { tenancy })
      });
    }
  }
];
const holds = async (store: MemoryStore) => (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();

describe.each(OPENERS)("$name", (opener) => {
  it("multi-tenant: a put of a record naming no orgId throws MemoryScopeError and writes nothing", async () => {
    const store = await opener.open("multi-tenant");
    for (const [label, input] of NO_ORG) {
      await expect(store.put(input), label).rejects.toMatchObject(putRefusal);
    }
    expect(await holds(store)).toEqual([]);
    expect((await store.put({ ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ada's note in acme" })).orgId).toBe("acme");
    expect(await holds(store)).toEqual(["ada's note in acme"]);
  });

  it("single-org (left out or given): a record naming no orgId is written, as before", async () => {
    for (const tenancy of [undefined, "single-org"] as const) {
      const store = await opener.open(tenancy);
      for (const [, input] of NO_ORG.slice(0, 3)) await store.put(input);
      expect(await holds(store), String(tenancy)).toEqual(["a global note", "a user note", "an agent note"]);
    }
  });
});

/** A scripted model: calls `toolName` with `args` on its first turn, then echoes the tool result. */
function scripted(toolName: string, args: Record<string, string>): ModelProvider & { readonly results: string[] } {
  const results: string[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const tool = [...request.messages].reverse().find((message) => message.role === "tool");
      if (tool === undefined) {
        return { content: "", toolCalls: [{ id: `call_${toolName}`, name: toolName, arguments: args }] };
      }
      const text = typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
      results.push(text);
      return { content: `done: ${text}` };
    }
  } as ModelProvider & { readonly results: string[] };
}

const STORES: ReadonlyArray<readonly [string, (tenancy: MemoryTenancy) => Promise<MemoryStore>]> = [
  ["InMemoryMemoryStore", async (tenancy) => new InMemoryMemoryStore({ embedder: null, tenancy })],
  ["SqliteMemoryStore", async (tenancy) => SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy })]
];
const failures = (trace: InMemoryTraceSink) =>
  trace.events.filter((event) => event.kind === "memory.write.failed").map((event) => event.data as { scope?: string; error?: string });
const RUNS = {
  "ada@acme": { userId: "ada", orgId: "acme", sessionId: "monday" },
  "ada, no orgId": { userId: "ada", sessionId: "monday" }
} as const;

describe.each(STORES)("an agent run on a %s", (_name, open) => {
  it.each([
    ["multi-tenant", "ada, no orgId", false],
    ["multi-tenant", "ada@acme", true],
    ["single-org", "ada, no orgId", true]
  ] as const)("%s, a run for %s: memory_remember stores the fact: %s; a refusal is the tool's answer, traced, and the run goes on", async (tenancy, run, stored) => {
    const store = await open(tenancy);
    const trace = new InMemoryTraceSink();
    const saver = scripted("memory_remember", { fact: "Ada prefers aisle seats." });
    const output = await runAgent(agent({ name: "Concierge", instructions: "Save facts.", model: "scripted", tools: memoryTools({ store }) }), "Remember: aisle seats.", {
      providers: [saver],
      memory: store,
      trace,
      run: RUNS[run]
    });
    expect(String(output.content)).toMatch(/^done: /);
    const saved = (await store.list(undefined, { allTenants: true })).filter((record) => record.content === "Ada prefers aisle seats.");
    if (stored) {
      expect(saver.results[0]).toContain(`"ok":true`);
      expect(saved).toHaveLength(1);
      expect(failures(trace)).toEqual([]);
    } else {
      expect(saver.results[0]).toContain(`"ok":false`);
      expect(saver.results[0]).toContain(REFUSAL_TEXT);
      expect(saved).toEqual([]);
      expect(failures(trace)).toEqual([{ scope: "user", error: expect.stringContaining(REFUSAL_TEXT) }]);
    }
  });

  it.each([
    ["multi-tenant", "ada, no orgId", false],
    ["multi-tenant", "ada@acme", true],
    ["single-org", "ada, no orgId", true]
  ] as const)("%s, a run for %s: the automatic conversation write is stored: %s; a refusal is traced and the run completes", async (tenancy, run, stored) => {
    const store = await open(tenancy);
    const trace = new InMemoryTraceSink();
    const answering = { id: "scripted", supports: ["text"], generate: async () => ({ content: "Noted." }) } as unknown as ModelProvider;
    const output = await runAgent(
      agent({ name: "Concierge", instructions: "Answer.", model: "scripted", memory: { enabled: true, scopes: ["session"], writeUserMessages: true } }),
      "I prefer aisle seats.",
      { providers: [answering], memory: store, trace, run: RUNS[run] }
    );
    expect(output.content).toBe("Noted.");
    const saved = (await store.list(undefined, { allTenants: true })).filter((record) => record.content === "I prefer aisle seats.");
    expect(saved).toHaveLength(stored ? 1 : 0);
    expect(output.memoriesWritten.map((record) => record.content)).toEqual(stored ? ["I prefer aisle seats."] : []);
    expect(failures(trace)).toEqual(stored ? [] : [{ scope: "session", error: expect.stringContaining(REFUSAL_TEXT) }]);
  });
});

/** A model that answers and emits one confident lesson, which an automatic learning policy promotes into agent memory. */
const LESSON = "Omega agents should reuse verified memory before tool calls.";
const teaching: ModelProvider = {
  id: "teaching",
  supports: ["text"],
  async generate(): Promise<ModelResponse> {
    return { content: "Done.", learningSignals: [{ kind: "fact", content: LESSON, confidence: 0.9, tags: ["omega"] }] };
  }
} as ModelProvider;
const learner: AgentSpec = {
  id: "learner",
  name: "Learner",
  instructions: "Answer.",
  model: "teaching",
  learning: { mode: "automatic" }
};

describe.each(STORES)("a learning promotion in a run on a %s", (_name, open) => {
  it.each([
    ["multi-tenant", { userId: "ada", orgId: "acme" }, false],
    ["multi-tenant", { userId: "ada" }, false],
    ["single-org", { userId: "ada" }, true]
  ] as const)("%s, run %j: the lesson is promoted into memory: %s; a refusal is traced, the item stays unpromoted and the run completes", async (tenancy, run, promoted) => {
    const memory = await open(tenancy);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(teaching), memory, learning: new InMemoryLearningStore(), trace });
    const output = await runtime.run(learner, { input: "Go.", sessionId: "s1", ...run });
    expect(output.content).toBe("Done.");
    const lessons = (await memory.list(undefined, { allTenants: true })).filter((record) => record.content === LESSON);
    expect(lessons).toHaveLength(promoted ? 1 : 0);
    expect(output.learningItems.map((item) => item.status)).toEqual([promoted ? "promoted" : "approved"]);
    // The learning engine knows only the agent, so its record names no organization: a multi-tenant store refuses it.
    expect(failures(trace)).toEqual(promoted ? [] : [{ scope: "agent", error: expect.stringContaining(REFUSAL_TEXT) }]);
  });
});

describe("only the scope refusal is caught", () => {
  it("a store that fails a learning promotion's put for another reason fails the run, as before, untraced as a refusal", async () => {
    class FailingAgentWrites extends InMemoryMemoryStore {
      override async put(record: RecordInput, opts?: Parameters<InMemoryMemoryStore["put"]>[1]): Promise<MemoryRecord> {
        if (record.scope === "agent") throw new Error("backend down");
        return super.put(record, opts);
      }
    }
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(teaching), memory: new FailingAgentWrites({ embedder: null }), learning: new InMemoryLearningStore(), trace });
    await expect(runtime.run(learner, { input: "Go.", sessionId: "s1", userId: "ada" })).rejects.toThrow(/backend down/);
    expect(failures(trace)).toEqual([]);
  });
});
