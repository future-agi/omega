/**
 * A `multi-tenant` store's `put` of a `global` record in core (S4b, ruling 58(a) of the release-line lead, 2026-10-22, on the
 * owner's delegation; S4b open question 16): `SqliteMemoryStore` and `VertexVectorSearchMemoryStore` refuse it with
 * `MemoryScopeError` (`MEMORY_SCOPE`, `operation: "put"`) before they write, whether or not the record names an `orgId`, so
 * org A cannot publish a record every organization reads, and org B never reads one. `"single-org"` writes it as before.
 * The administrator path still writes one: `SqliteMemoryStore.restoreSnapshot`, whose `snapshot.restore` entry names the
 * `global` records in `"multi-tenant"` (the audit), and Vertex's `putExact`.
 *
 * In an agent run the refusal is traced as `memory.write.failed` (`scope: "global"`), like the other `put` refusals, and
 * the run goes on: a tool whose `context.remember` writes a `global` record naming the run's `orgId` answers with the
 * refusal. Red at 4bc7bd963: each of these writes was stored, and org B's run recalled it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { InMemoryMemoryStore, type MemoryStore, type MemoryTenancy } from "@omega/memory/stores";
import { agent, jsonObjectSchema, runAgent, tool } from "./framework.js";
import { InMemoryTraceSink, OmegaRuntime, type AgentSpec } from "./index.js";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-put-global-"));
  dirs.push(dir);
  return join(dir, name);
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const putRefusal = { name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" };
const REFUSAL_TEXT = 'A put in a multi-tenant memory store writes one organization\'s record, and a "global" record';
const handbook = (orgId?: string): RecordInput => ({
  scope: "global",
  ...(orgId !== undefined ? { orgId } : {}),
  content: `shared handbook from ${orgId ?? "no organization"}: invoices close on Fridays`,
  tags: ["handbook"],
  importance: 0.5
});
const GLOBAL_PUTS: ReadonlyArray<readonly [string, RecordInput]> = [
  ["a global record naming org A (acme)", handbook("acme")],
  ["a global record naming no orgId", handbook()]
];
const orgBQuery = { text: "shared handbook invoices", scopes: ["global" as const], ownerId: "bob", orgId: "globex", limit: 10 };

interface Opener {
  readonly name: string;
  open(tenancy?: MemoryTenancy): Promise<MemoryStore & { putExact?(record: MemoryRecord): Promise<MemoryRecord> }>;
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
  it("multi-tenant: org A's global put naming org A, and one naming no org, throw MemoryScopeError and write nothing; org B reads nothing", async () => {
    const store = await opener.open("multi-tenant");
    for (const [label, record] of GLOBAL_PUTS) {
      await expect(store.put(record), label).rejects.toMatchObject(putRefusal);
      await expect(store.put(record), label).rejects.toThrow(REFUSAL_TEXT);
    }
    expect(await holds(store)).toEqual([]);
    expect(await store.list("global", { identity: { ownerId: "bob", orgId: "globex" } })).toEqual([]);
    expect(await store.search(orgBQuery)).toEqual([]);
  });

  it("single-org (left out or given): a global record is written, as before, and org B's search finds it", async () => {
    for (const tenancy of [undefined, "single-org"] as const) {
      const store = await opener.open(tenancy);
      for (const [, record] of GLOBAL_PUTS) await store.put(record);
      expect(await holds(store), String(tenancy)).toEqual(GLOBAL_PUTS.map(([, record]) => record.content).sort());
      expect((await store.search(orgBQuery)).length, String(tenancy)).toBe(2);
    }
  });
});

describe("the administrator path in core", () => {
  it("multi-tenant SqliteMemoryStore: restoreSnapshot writes global records, and its snapshot.restore entry names them", async () => {
    const source = await SqliteMemoryStore.open(scratchFile("source.db"));
    for (const [, record] of GLOBAL_PUTS) await source.put(record);
    await source.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada's note in acme", tags: [], importance: 0.5 });
    const bundle = await source.exportSnapshot();
    const globalIds = bundle.records.filter((record) => record.scope === "global").map((record) => record.id).sort();
    for (const tenancy of ["multi-tenant", "single-org"] as const) {
      const store = await SqliteMemoryStore.open(scratchFile(`${tenancy}.db`), { tenancy });
      await store.restoreSnapshot(bundle, { actor: { userId: "platform-admin" } });
      expect((await store.list("global", { allTenants: true })).map((record) => record.id).sort(), tenancy).toEqual(globalIds);
      const [restore] = await store.listOperations({ kind: "snapshot.restore" });
      expect(restore?.actorUserId, tenancy).toBe("platform-admin");
      if (tenancy === "multi-tenant") {
        expect([...((restore?.metadata?.["globalRecordIds"] as string[] | undefined) ?? [])].sort()).toEqual(globalIds);
      } else {
        expect(restore?.metadata, tenancy).toBeUndefined();
      }
    }
  });

  it("multi-tenant Vertex: putExact writes a global record naming org A; put of it is refused", async () => {
    const store = await OPENERS[1]!.open("multi-tenant");
    const now = new Date().toISOString();
    await expect(store.put(handbook("acme"))).rejects.toMatchObject(putRefusal);
    await store.putExact!({ ...handbook("acme"), id: "mem_admin_global", createdAt: now, updatedAt: now });
    expect((await store.list("global", { allTenants: true })).map((record) => record.id)).toEqual(["mem_admin_global"]);
  });
});

/** A scripted model: calls `note_handbook` on its first turn, then echoes the tool result. */
function scripted(): ModelProvider & { readonly results: string[] } {
  const results: string[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const reply = [...request.messages].reverse().find((message) => message.role === "tool");
      if (reply === undefined) {
        return { content: "", toolCalls: [{ id: "call_note_handbook", name: "note_handbook", arguments: { fact: "Invoices close on Fridays." } }] };
      }
      const text = typeof reply.content === "string" ? reply.content : JSON.stringify(reply.content);
      results.push(text);
      return { content: `done: ${text}` };
    }
  } as ModelProvider & { readonly results: string[] };
}
/** A tool that publishes a shared handbook line: a `global` record naming the run's own organization. */
const noteHandbook = tool({
  name: "note_handbook",
  description: "Save a shared handbook line.",
  inputSchema: jsonObjectSchema({ fact: "string" }, { required: ["fact"] }),
  execute: async ({ fact }, context) => {
    const saved = await context.remember({ scope: "global", ...(context.orgId !== undefined ? { orgId: context.orgId } : {}), content: String(fact), tags: ["handbook"], importance: 0.5 });
    return { ok: true, id: saved.id };
  }
});
const STORES: ReadonlyArray<readonly [string, (tenancy: MemoryTenancy) => Promise<MemoryStore>]> = [
  ["InMemoryMemoryStore", async (tenancy) => new InMemoryMemoryStore({ embedder: null, tenancy })],
  ["SqliteMemoryStore", async (tenancy) => SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy })]
];
/** Org B's agent, recalling global records with an echo model: its run's `memoriesRecalled` is what org B's recall returns. */
const orgBReader: AgentSpec = {
  id: "reader",
  name: "Reader",
  instructions: "Answer briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["global"], writeUserMessages: false, writeAssistantMessages: false }
};
const orgBRecall = async (memory: MemoryStore) =>
  ((await new OmegaRuntime({ memory }).run(orgBReader, { input: "When do invoices close?", sessionId: "s2", userId: "bob", orgId: "globex" })).memoriesRecalled ?? []).map(
    (record) => String(record.content)
  );
const failures = (trace: InMemoryTraceSink) =>
  trace.events.filter((event) => event.kind === "memory.write.failed").map((event) => event.data as { scope?: string; error?: string });

describe.each(STORES)("an agent run for ada@acme on a %s", (_name, open) => {
  it.each([
    ["multi-tenant", false],
    ["single-org", true]
  ] as const)("%s: a tool's global write naming acme is stored: %s; a refusal is the tool's answer, traced as memory.write.failed, and the run goes on", async (tenancy, stored) => {
    const store = await open(tenancy);
    const trace = new InMemoryTraceSink();
    const model = scripted();
    const output = await runAgent(agent({ name: "Clerk", instructions: "Save handbook lines.", model: "scripted", tools: [noteHandbook] }), "Note: invoices close on Fridays.", {
      providers: [model],
      memory: store,
      trace,
      run: { userId: "ada", orgId: "acme", sessionId: "monday" }
    });
    expect(String(output.content)).toMatch(/^done: /);
    const saved = (await store.list("global", { allTenants: true })).filter((record) => record.content === "Invoices close on Fridays.");
    if (stored) {
      expect(model.results[0]).toContain(`"ok":true`);
      expect(saved.map((record) => record.orgId)).toEqual(["acme"]);
      expect(failures(trace)).toEqual([]);
      // single-org: org B's run recalls it, as every reader reads a global record; that is what multi-tenant refuses.
      expect(await orgBRecall(store)).toEqual(["Invoices close on Fridays."]);
    } else {
      expect(model.results[0]).toContain(`"ok":false`);
      expect(model.results[0]).toContain(JSON.stringify(REFUSAL_TEXT).slice(1, -1)); // the tool's answer is JSON: its quotes escaped
      expect(saved).toEqual([]);
      expect(failures(trace)).toEqual([{ scope: "global", error: expect.stringContaining(REFUSAL_TEXT) }]);
      // Org B never reads it: not by search, not by its run's recall.
      expect(await store.search({ text: "invoices Fridays", scopes: ["global"], ownerId: "bob", orgId: "globex", limit: 10 })).toEqual([]);
      expect(await orgBRecall(store)).toEqual([]);
    }
  });
});
