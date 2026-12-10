/**
 * A `multi-tenant` store's reads, and an identity that names no id, on core's two
 * record stores and in a run: `SqliteMemoryStore` and `VertexVectorSearchMemoryStore` on its in-process fake service. A
 * `list` whose identity, or a `search` whose query, names an owner, workspace, agent or session but no `orgId` throws
 * `MemoryScopeError` (`MEMORY_SCOPE`) before the store is read, as a `delete` does; an identity that names no id, on `list`,
 * `search` or `delete`, throws `MemoryIdentityRequiredError`. Ordinary org-less reads on a `"single-org"` store
 * see only matching org-less and global records; explicit administrator filters still span organizations. In a run, recall
 * on a multi-tenant store needs the run's `orgId`: without it the refusal is traced as `recallError` and the run answers with
 * nothing recalled; with it, recall is unchanged. `packages/memory/src/memory-identity-scope-tenancy.test.ts` covers the
 * memory package's stores, every backend driver, the gate's helpers, the view and the conformance kit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { InMemoryMemoryStore, type MemoryScopeIdentity, type MemoryStore, type MemoryTenancy } from "@omega/memory/stores";
import { createMemoryRecord as mintRecordAsPut, memorySnapshotBundleFingerprint as fingerprintOfBundle, type MemorySnapshotBundle as AdministratorBundle } from "@omega/memory/stores";
import { agent, runAgent } from "./framework.js";
import { InMemoryTraceSink, OmegaRuntime, type AgentSpec } from "./index.js";
import { memoryTools } from "./memory-tools.js";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryQuery, MemoryRecord, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-identity-scope-"));
  dirs.push(dir);
  return join(dir, name);
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["identity-scope"], importance: 0.5 };
const CORPUS: Readonly<Record<string, RecordInput>> = {
  ADA_ACME: { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  ADA_GLOBEX: { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  ADA_NO_ORG: { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  SHARED: { ...base, scope: "global", content: "SHARED handbook note" }
};
const ALL = Object.values(CORPUS).map((input) => input.content).sort();
const NO_ORG: ReadonlyArray<readonly [string, MemoryScopeIdentity]> = [
  ["{ ownerId }", { ownerId: "ada" }],
  ["{ agentId }", { agentId: "bot" }],
  ['{ ownerId, orgId: "" }', { ownerId: "ada", orgId: "" }],
  ["{ sessionId }", { sessionId: "s1" }]
];
const SINGLE_ORG_SEES: Readonly<Record<string, readonly string[]>> = {
  "{ ownerId }": ["ADA-NO-ORG user note", "SHARED handbook note"],
  "{ agentId }": ["SHARED handbook note"],
  '{ ownerId, orgId: "" }': ["ADA-NO-ORG user note", "SHARED handbook note"],
  "{ sessionId }": ["SHARED handbook note"]
};
const EMPTY: ReadonlyArray<readonly [string, MemoryScopeIdentity | undefined]> = [
  ["{}", {}],
  ["undefined", undefined],
  ['{ orgId: "" }', { orgId: "" }],
  ["every id null", { ownerId: null, orgId: null, workspaceId: null, agentId: null, sessionId: null } as unknown as MemoryScopeIdentity]
];
const ADA_ACME: MemoryScopeIdentity = { ownerId: "ada", orgId: "acme" };
const scopeRefusal = (operation: string) => ({ code: "MEMORY_SCOPE", name: "MemoryScopeError", operation });
const identityRefusal = (operation: string) => ({ code: "MEMORY_IDENTITY_REQUIRED", name: "MemoryIdentityRequiredError", operation });
const contents = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.content).sort();
const queryFor = (identity: MemoryScopeIdentity | undefined): MemoryQuery =>
  ({ text: "note", scopes: ["user", "global"], limit: 20, ...(identity !== null && typeof identity === "object" ? identity : {}) }) as MemoryQuery;
async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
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

interface Opener {
  readonly name: string;
  open(tenancy: MemoryTenancy): Promise<{ readonly store: MemoryStore; reads(): number }>;
}
const OPENERS: readonly Opener[] = [
  {
    name: "SqliteMemoryStore",
    async open(tenancy) {
      const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy });
      return { store, reads: countCalls((store as unknown as { db: object }).db, "prepare") };
    }
  },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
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
        tenancy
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

describe.each(OPENERS)("$name", (opener) => {
  it("multi-tenant: list, search and delete for an identity naming no orgId, or no id, throw before the store is read and change nothing", async () => {
    const { store, reads } = await opener.open("multi-tenant");
    const ids = await seed(store);
    const readsBefore = reads();
    for (const [label, identity] of [...NO_ORG, ...EMPTY]) {
      const refusal = NO_ORG.some(([name]) => name === label) ? scopeRefusal : identityRefusal;
      for (const scope of [undefined, "user"] as const) {
        expect(await caught(() => store.list(scope, { identity })), `${label} list ${scope}`).toMatchObject(refusal("list"));
      }
      expect(await caught(() => store.search(queryFor(identity))), `${label} search`).toMatchObject(refusal("search"));
      for (const id of [ids["ADA_NO_ORG"]!, ids["SHARED"]!, "mem_does_not_exist"]) {
        expect(await caught(() => store.delete(id, { identity })), `${label} delete`).toMatchObject(refusal("delete"));
      }
    }
    expect(reads() - readsBefore, "nothing was read").toBe(0);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(ALL);
  });

  it("multi-tenant: an identity that names one tenant reads as before; allTenants: true takes an identity naming no orgId as a filter", async () => {
    const { store } = await opener.open("multi-tenant");
    await seed(store);
    expect(contents(await store.list(undefined, { identity: ADA_ACME }))).toEqual(["ADA-ACME user note", "ADA-NO-ORG user note", "SHARED handbook note"]);
    expect(contents((await store.search(queryFor(ADA_ACME))).map((result) => result.record))).toEqual(["ADA-ACME user note", "ADA-NO-ORG user note", "SHARED handbook note"]);
    expect(contents(await store.list(undefined, { identity: { ownerId: "ada" }, allTenants: true }))).toEqual(ALL);
  });

  it("single-org: org-less reads exclude org-tagged records; delete keeps its ownership rule", async () => {
    const { store } = await opener.open("single-org");
    const ids = await seed(store);
    for (const [label, identity] of [...NO_ORG, ...EMPTY]) {
      const expected = SINGLE_ORG_SEES[label] ?? ["SHARED handbook note"];
      expect(contents(await store.list(undefined, { identity })), `${label} list`).toEqual(expected);
      expect(contents((await store.search(queryFor(identity))).map((result) => result.record)), `${label} search`).toEqual(expected);
      expect(await store.delete(ids["SHARED"]!, { identity }), `${label} delete`).toBe(false);
    }
    expect(await store.delete(ids["ADA_NO_ORG"]!, { identity: { ownerId: "ada" } })).toBe(true);
  });
});

const recallAgent: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  instructions: "Answer briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["user", "global"], writeUserMessages: false, writeAssistantMessages: false }
};

describe("recall in a run on a multi-tenant store", () => {
  it("without the run's orgId, recall is refused before the store is read, traced as recallError, and the run answers with nothing recalled", async () => {
    const memory = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    await seed(memory);
    const trace = new InMemoryTraceSink();
    const output = await new OmegaRuntime({ memory, trace }).run(recallAgent, { input: "What note do I have?", sessionId: "s1", userId: "ada" });
    expect(String(output.content).length).toBeGreaterThan(0);
    expect(output.memoriesRecalled ?? []).toHaveLength(0);
    const recalled = trace.events.find((event) => event.kind === "memory.recalled")?.data as { recallError?: string } | undefined;
    expect(recalled?.recallError).toMatch(/^A search that acts for an identity must name its organization: the query names ownerId, .*but no orgId\./);
  });

  it("with the run's orgId, recall returns that organization's records and the ones that name none, as before", async () => {
    const memory = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    await seed(memory);
    const output = await new OmegaRuntime({ memory }).run(recallAgent, { input: "What note do I have?", sessionId: "s1", userId: "ada", orgId: "acme" });
    expect((output.memoriesRecalled ?? []).map((record) => String(record.content)).sort()).toEqual(["ADA-ACME user note", "ADA-NO-ORG user note", "SHARED handbook note"]);
  });

  it("single-org: a run without an orgId recalls only the user's org-less records and global records", async () => {
    const memory = new InMemoryMemoryStore();
    await seed(memory);
    const output = await new OmegaRuntime({ memory }).run(recallAgent, { input: "What note do I have?", sessionId: "s1", userId: "ada" });
    expect((output.memoriesRecalled ?? []).map((record) => String(record.content)).sort()).toEqual(SINGLE_ORG_SEES["{ ownerId }"]);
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

describe("memoryTools' memory_search on a multi-tenant store", () => {
  it.each([
    ["the run names its orgId", { userId: "ada", orgId: "acme", sessionId: "monday" }],
    ["the run names no orgId", { userId: "ada", sessionId: "monday" }]
  ] as const)("%s", async (label, run) => {
    const store = new InMemoryMemoryStore({ embedder: null, tenancy: "multi-tenant" });
    await seed(store);
    const searcher = scripted("memory_search", { query: "note" });
    await runAgent(agent({ name: "Concierge", instructions: "Search.", model: "scripted", tools: memoryTools({ store }) }), "What do you know?", {
      providers: [searcher],
      memory: store,
      run
    });
    const answer = searcher.results[0] ?? "";
    if (label === "the run names its orgId") {
      expect(answer).toContain('"ok":true');
      expect(answer).toContain("ADA-ACME user note");
      expect(answer).not.toContain("ADA-GLOBEX user note");
    } else {
      expect(answer).not.toContain("ADA-ACME user note");
      expect(answer).not.toContain("ADA-GLOBEX user note");
      expect(answer).toMatch(/must name its organization/);
    }
  });
});
