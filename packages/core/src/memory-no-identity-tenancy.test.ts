/**
 * Calls with no identity follow the store's tenancy on core's two record
 * stores: `SqliteMemoryStore`, which keeps an operation log, and `VertexVectorSearchMemoryStore` on its in-process fake
 * service, which keeps none. A `list` or `delete` with no `identity` key is the administrator's in a `"single-org"` store,
 * as before, and throws `MemoryIdentityRequiredError` before the store is read in a `"multi-tenant"` one. There the
 * administrator lists with `allTenants: true`, and deletes with it and an `actor` where an operation log records the
 * delete (SQLite; Vertex refuses it). Also: SQLite's own `project` and `exportSnapshot` still read every record, the
 * tenant view acts for its identity on every call, and `SqliteMemoryStore.open` checks the tenancy before it creates the
 * database file. `packages/memory/src/memory-no-identity-tenancy.test.ts` covers the memory
 * package's stores, every backend driver, the gate's helpers and the view.
 *
 * Earlier, `memoryTools`' remember stored the fact and then threw at `checkMemoryDurability`'s list, and
 * an agent's memory conflict gate refused every write, in a multi-tenant store. Both read as the administrator now and
 * keep only what they need (a yes or no for one id; the candidate's own tenant), so the tool answers `ok: true` in both
 * modes. `applyOmegaDurableTaskMemoryWriteStep` is pinned as documented: refused at its read, before it writes the store.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createTenantScopedMemoryStore } from "@omega/memory";
import { InMemoryMemoryStore, MemoryIdentityRequiredError, type MemoryDeleteOptions, type MemoryListOptions, type MemoryScopeIdentity, type MemoryStore, type MemoryTenancy } from "@omega/memory/stores";
import { createMemoryRecord as mintRecordAsPut, memorySnapshotBundleFingerprint as fingerprintOfBundle, type MemorySnapshotBundle as AdministratorBundle } from "@omega/memory/stores";
import { createContextLease } from "./agent-communication.js";
import { applyOmegaDurableTaskMemoryWriteStep, type ApplyOmegaDurableTaskMemoryWriteStepInput } from "./durable-task.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { agent, runAgent } from "./framework.js";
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
  const dir = mkdtempSync(join(tmpdir(), "omega-core-no-identity-"));
  dirs.push(dir);
  return join(dir, name);
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["no-identity"], importance: 0.5 };
const CORPUS: Readonly<Record<string, RecordInput>> = {
  ADA_ACME: { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  ADA_GLOBEX: { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  ADA_NO_ORG: { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  SHARED: { ...base, scope: "global", content: "SHARED handbook" }
};
const ALL = Object.values(CORPUS).map((input) => input.content).sort();
const ACTOR = { userId: "dpo@platform" };
const ADA_ACME: MemoryScopeIdentity = { ownerId: "ada", orgId: "acme" };
const refused = { code: "MEMORY_IDENTITY_REQUIRED" } as const;
const NO_IDENTITY_LISTS: ReadonlyArray<readonly [string, MemoryListOptions | undefined]> = [
  ["no options", undefined],
  ["{}", {}],
  ["allTenants: false", { allTenants: false }]
];
const NO_IDENTITY_DELETES: ReadonlyArray<readonly [string, MemoryDeleteOptions | undefined]> = [
  ["no options", undefined],
  ["{}", {}],
  ["only an actor", { actor: ACTOR }],
  ["only redactContent", { redactContent: true }],
  ["allTenants: false", { allTenants: false, actor: ACTOR }]
];
const contents = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.content).sort();

interface Opened {
  readonly store: MemoryStore;
  /** How many times the store read its records: SQLite's prepared statements, Vertex's `loadAll()`. */
  reads(): number;
}
interface Opener {
  readonly name: string;
  readonly logged: boolean;
  open(tenancy: MemoryTenancy | undefined): Promise<Opened>;
}
function countCalls(target: object, method: string): () => number {
  let calls = 0;
  const holder = target as Record<string, unknown>;
  const original = holder[method] as (...args: unknown[]) => unknown;
  holder[method] = function (this: unknown, ...args: unknown[]) {
    calls += 1;
    return original.apply(this, args);
  };
  return () => calls;
}
const OPENERS: readonly Opener[] = [
  {
    name: "SqliteMemoryStore",
    logged: true,
    async open(tenancy) {
      const store = await SqliteMemoryStore.open(scratchFile("memory.db"), tenancy === undefined ? {} : { tenancy });
      return { store, reads: countCalls((store as unknown as { db: object }).db, "prepare") };
    }
  },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
    logged: false,
    async open(tenancy) {
      const fake = createVertexVectorSearchFakeService();
      const store = await VertexVectorSearchMemoryStore.open({
        indexName: fake.indexName,
        endpointName: fake.endpointName,
        deployedIndexId: fake.deployedIndexId,
        queryBaseUrl: fake.queryBaseUrl,
        vectorDimensions: fake.dimensions,
        transport: fake.transport,
        embedder: null,
        ...(tenancy === undefined ? {} : { tenancy })
      });
      return { store, reads: countCalls(store, "loadAll") };
    }
  }
];

/**
 * A `multi-tenant` store's `put` refuses a record that names no `orgId`, so a corpus holding such records is
 * seeded as the platform administrator: on a `multi-tenant` store each record is minted as `put` mints it, then written with
 * the store's exact write (`putExact`, Vertex) or one snapshot restore (the in-memory and SQLite stores).
 */
async function putAllAsAdministrator(
  store: { put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> },
  inputs: ReadonlyArray<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">>
): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  if ((store as { readonly tenancy?: unknown }).tenancy !== "multi-tenant") {
    for (const input of inputs) written.push(await store.put(input));
    return written;
  }
  const records = inputs.map((input) => mintRecordAsPut(input) as MemoryRecord);
  const exact = (store as { putExact?: (given: MemoryRecord) => Promise<MemoryRecord> }).putExact;
  if (typeof exact === "function") {
    for (const record of records) written.push(await exact.call(store, record));
    return written;
  }
  const snapshots = store as unknown as { exportSnapshot(): Promise<AdministratorBundle>; restoreSnapshot(bundle: AdministratorBundle): Promise<unknown> };
  const bundle = await snapshots.exportSnapshot();
  const all = [...bundle.records, ...records];
  // A restore places records in the organizations they name only from a bundle whose sha256-v3
  // fingerprint covers each orgId, so the administrator's seed is sealed as one.
  const sealed = { ...bundle, records: all, fingerprintVersion: "sha256-v3" as const };
  await snapshots.restoreSnapshot({ ...sealed, fingerprint: fingerprintOfBundle(sealed) });
  return records;
}

async function seed(store: MemoryStore): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  const written = await putAllAsAdministrator(store, Object.values(CORPUS));
  Object.keys(CORPUS).forEach((key, index) => (ids[key] = written[index]!.id));
  return ids;
}
type Logged = MemoryStore & { listOperations(): Promise<Array<{ kind: string; actorUserId?: string; metadata?: unknown }>> };

describe.each(OPENERS)("$name", (opener) => {
  it("single-org (left out or given): a list or delete with no identity is the administrator's, as before", async () => {
    for (const tenancy of [undefined, "single-org"] as const) {
      for (const [label, options] of NO_IDENTITY_LISTS) {
        const { store } = await opener.open(tenancy);
        await seed(store);
        expect(contents(await store.list(undefined, options)), `${tenancy} ${label}`).toEqual(ALL);
      }
      for (const [label, options] of NO_IDENTITY_DELETES) {
        const { store } = await opener.open(tenancy);
        const ids = await seed(store);
        expect(await store.delete(ids["ADA_GLOBEX"]!, options), `${tenancy} ${label}`).toBe(true);
        expect(await store.delete(ids["SHARED"]!, options), `${tenancy} ${label}`).toBe(true);
      }
    }
  }, 60_000);

  it("multi-tenant: a list or delete with no identity throws MemoryIdentityRequiredError before the store is read, and changes nothing", async () => {
    const { store, reads } = await opener.open("multi-tenant");
    const ids = await seed(store);
    const operations = opener.logged ? (await (store as Logged).listOperations()).length : 0;
    const readsBefore = reads();
    for (const [label, options] of NO_IDENTITY_LISTS) {
      for (const scope of [undefined, "user"] as const) {
        const error = await store.list(scope, options).then(() => undefined, (caught: unknown) => caught);
        expect(error, `${label} ${scope}`).toBeInstanceOf(MemoryIdentityRequiredError);
        expect(error, `${label} ${scope}`).toMatchObject({ ...refused, operation: "list" });
      }
    }
    for (const [label, options] of NO_IDENTITY_DELETES) {
      for (const id of [ids["ADA_GLOBEX"]!, ids["SHARED"]!, "mem_does_not_exist"]) {
        await expect(store.delete(id, options), `${label} ${id}`).rejects.toMatchObject({ ...refused, operation: "delete" });
      }
    }
    expect(reads() - readsBefore, "nothing was read").toBe(0);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(ALL);
    if (opener.logged) expect((await (store as Logged).listOperations()).length, "no log entry").toBe(operations);
  });

  it("multi-tenant: the administrator lists with allTenants: true, and deletes with it and an actor where an operation log records it", async () => {
    const { store } = await opener.open("multi-tenant");
    const ids = await seed(store);
    expect(contents(await store.list("user", { allTenants: true }))).toEqual(["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"]);
    expect(contents(await store.list(undefined, { identity: ADA_ACME, allTenants: true }))).toEqual(contents(await store.list(undefined, { identity: ADA_ACME })));
    if (!opener.logged) {
      await expect(store.delete(ids["SHARED"]!, { allTenants: true, actor: ACTOR })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
      expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(ALL);
      return;
    }
    expect(await store.delete(ids["SHARED"]!, { allTenants: true, actor: ACTOR })).toBe(true);
    const [entry, ...rest] = (await (store as Logged).listOperations()).filter((operation) => operation.kind === "record.delete");
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ actorUserId: "dpo@platform", metadata: { allTenants: true, deletedCount: 1 } });
  });

  it("multi-tenant: the tenant view acts for its identity on every call; an empty identity's view is refused (ruling d)", async () => {
    const { store } = await opener.open("multi-tenant");
    const ids = await seed(store);
    const view = createTenantScopedMemoryStore(store, ADA_ACME);
    expect(contents(await view.list())).toEqual(["ADA-ACME user note", "ADA-NO-ORG user note", "SHARED handbook"]);
    expect(await view.delete(ids["ADA_NO_ORG"]!)).toBe(false);
    expect(await view.delete(ids["ADA_ACME"]!)).toBe(true);
    for (const identity of [{}, { orgId: "" }] as MemoryScopeIdentity[]) {
      const empty = createTenantScopedMemoryStore(store, identity);
      await expect(empty.list()).rejects.toMatchObject({ ...refused, operation: "list" });
      await expect(empty.delete(ids["SHARED"]!)).rejects.toMatchObject({ ...refused, operation: "delete" });
    }
  });
});

describe("SqliteMemoryStore", () => {
  it("multi-tenant: its own project and exportSnapshot still read every record", async () => {
    const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: "multi-tenant" });
    await seed(store);
    const bundle = await store.exportSnapshot();
    expect(contents(bundle.records)).toEqual(ALL);
    expect((await store.project()).nodes.filter((node) => node.kind === "record").map((node) => node.id).sort()).toEqual(bundle.records.map((record) => record.id).sort());
  });

  it("open checks the tenancy before it creates the database file (L3)", async () => {
    const file = scratchFile("memory.db");
    for (const tenancy of ["hosted", "Multi-Tenant", "", null, 1, {}]) {
      await expect(SqliteMemoryStore.open(file, { tenancy: tenancy as MemoryTenancy }), JSON.stringify(tenancy)).rejects.toThrow(TypeError);
      expect(existsSync(file), JSON.stringify(tenancy)).toBe(false);
    }
    await expect(SqliteMemoryStore.open(file, { tenancy: {} as MemoryTenancy })).rejects.toThrow(/it was given an object\.$/);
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

const TOOL_STORES: ReadonlyArray<readonly [string, (tenancy: MemoryTenancy) => Promise<MemoryStore>]> = [
  ["InMemoryMemoryStore", async (tenancy) => new InMemoryMemoryStore({ embedder: null, tenancy })],
  ["SqliteMemoryStore", async (tenancy) => SqliteMemoryStore.open(scratchFile("tools.db"), { tenancy })]
];

describe.each(TOOL_STORES)("memoryTools on a %s answers ok: true in both modes, with and without a memory conflict policy (r3 H1)", (_name, open) => {
  it.each([
    ["single-org", "no conflict policy"],
    ["single-org", "a strict conflict policy"],
    ["multi-tenant", "no conflict policy"],
    ["multi-tenant", "a strict conflict policy"]
  ] as const)("%s, %s", async (tenancy, policy) => {
    const store = await open(tenancy);
    await store.put({ ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "Ada prefers window seats." });
    const saver = scripted("memory_remember", { fact: "Ada prefers aisle seats." });
    await runAgent(
      agent({ name: "Concierge", instructions: "Save facts.", model: "scripted", tools: memoryTools({ store }), ...(policy === "a strict conflict policy" ? { memoryConflictPolicy: { mode: "strict" } } : {}) }),
      "Remember: aisle seats.",
      { providers: [saver], memory: store, run: { userId: "ada", orgId: "acme", sessionId: "monday" } }
    );
    expect(saver.results[0]).toContain('"ok":true');
    expect(saver.results[0]).toContain('"checkedAgainst":"in-memory"');
    const saved = (await store.list(undefined, { allTenants: true })).filter((record) => record.content === "Ada prefers aisle seats.");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ scope: "user", ownerId: "ada", orgId: "acme" });
    expect(saver.results[0]).toContain(saved[0]!.id);
  });
});

describe("applyOmegaDurableTaskMemoryWriteStep reads the store with no identity", () => {
  it("multi-tenant: refused at that read, before it writes the store or its journal (the step is journaled only after the read). single-org: written", async () => {
    for (const tenancy of ["single-org", "multi-tenant"] as const) {
      const memory = new InMemoryMemoryStore({ embedder: null, tenancy });
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const notes = await memory.createBlock({ label: "release notes", content: "", scope: "agent", agentIds: ["writer"] });
      const write: ApplyOmegaDurableTaskMemoryWriteStepInput = {
        taskId: "release",
        epochId: "2026-09-25",
        stepId: "remember",
        idempotencyKey: "release-remember",
        journal,
        at: "2026-09-25T09:00:00.000Z",
        memory,
        lease: createContextLease({
          issuer: { id: "lead" },
          holder: { id: "writer", agentId: "writer" },
          refs: [{ kind: "memory", id: notes.id }],
          permissions: ["write_back"],
          createdAt: "2026-09-25T08:00:00.000Z",
          expiresAt: "2026-09-25T18:00:00.000Z"
        }),
        record: { scope: "agent", agentId: "writer", orgId: "acme", content: "2.4.0 ships on Friday.", tags: [], importance: 0.8 }
      };
      if (tenancy === "single-org") {
        expect((await applyOmegaDurableTaskMemoryWriteStep(write)).status).toBe("succeeded");
        expect(contents(await memory.list())).toEqual(["2.4.0 ships on Friday."]);
        continue;
      }
      await expect(applyOmegaDurableTaskMemoryWriteStep(write)).rejects.toMatchObject({ ...refused, operation: "list" });
      expect(await memory.list(undefined, { allTenants: true }), "the store is unchanged").toEqual([]);
      expect((await memory.listOperations()).filter((operation) => operation.kind.startsWith("record.")), "no record operation").toEqual([]);
      expect(await journal.get("release-remember"), "a store that refuses the read leaves no started entry").toBeUndefined();
    }
  });
});
