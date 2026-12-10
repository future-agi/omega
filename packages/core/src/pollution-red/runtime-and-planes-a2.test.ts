/**
 * P-POLL phase A2 red cases for @omega/core (work/p-poll/INVENTORY.md): the runtime's automatic memory recall and
 * writes, the verified-memory promotion subject, the Vertex store's stored-document check, the SharedMemoryPlane fences,
 * the delegated-work artifact records and their SQLite columns, the memory write screen, the team-optimization reuse
 * gate, the verified-tree input hash, sweep item 12 (the embodied slot) and a trace half for PP-43.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution its
 * inventory entry names, and expects the clean outcome again. Trace halves say so and assert that a named file makes no
 * inherited read during a run that also has a clean control. At 9517344c1 the polluted half fails. Phase B removed the
 * P_POLL_RED skip as each entry was fixed; since the P-POLL B2 verify repair (PP-48) every case here runs in the normal
 * suite. No model call, no network: the model is scripted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync } from "../../../../scripts/lib/pollution-harness.mjs";
import { createAgentSociety } from "../agent-communication.js";
import { omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal } from "../delegated-work.js";
import { createOmegaDelegatedWorkArtifactRecord, filterOmegaDelegatedWorkArtifactRecords } from "../delegated-work-store.js";
import { EmbodiedLayeredMemory } from "../embodied-layered-memory.js";
import { agent, runAgent } from "../framework.js";
import { createMemoryScopeRef } from "../harness-os-contracts.js";
import { createHarnessOs } from "../harness-os-runtime.js";
import { createVerifiedMemoryPromotion } from "../harness-os/runtime/verified-memory-promotion.js";
import { createAgentEndpoint, createOmegaWorktreeLease, SqliteOmegaDelegatedWorkArtifactStore } from "../index.js";
import { createVertexVectorSearchFakeService } from "../memory-vertex-vector-search-fake.js";
import { VertexVectorSearchMemoryStore } from "../memory-vertex-vector-search.js";
import { memoryTools } from "../memory-tools.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { screenMemoryRecordForWrite } from "../runtime-memory-write-screen.js";
import { createSharedMemoryPlane } from "../shared-memory-plane.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "../types.js";
import { inputHashOf } from "../verified-tree-memory.js";

const CONTROL = "control, clean prototype";
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-red-a2-"));
  dirs.push(dir);
  return dir;
}
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);

/** One OmegaRuntime.run with automatic memory, a run input that names no user, and a scripted model. */
async function runtimeRun(): Promise<{ promptHasAda: boolean; sessionWrites: unknown[] }> {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory"], importance: 0.9 });
  let prompt = "";
  const model = {
    id: "scripted", supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      prompt = JSON.stringify(request.messages);
      return { content: "done" };
    }
  } as unknown as ModelProvider;
  const runtime = new OmegaRuntime({ memory: store, providers: new ProviderRegistry().register(model) } as never);
  const spec = agent({ name: "Concierge", instructions: "Answer.", model: "scripted", memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true } } as never);
  await runtime.run(((spec as { spec?: unknown }).spec ?? spec) as never, { input: "Which seats does she prefer? aisle seats", sessionId: "monday" } as never);
  const sessionWrites = (await store.list()).filter((record) => record.scope === "session").map((record) => ({ ownerId: own(record, "ownerId") }));
  return { promptHasAda: prompt.includes("Ada prefers aisle seats"), sessionWrites };
}

// PP-43's trace half is fixed (P-POLL B2.3): it runs in the normal suite.
describe("P-POLL fixed: the run input framework.ts builds reads only own ids (PP-43 trace half, B2.3)", () => {
  // PP-43 trace half (the verify's LOW): framework.ts's run-input copy made inherited identity reads (red at 9517344c1
  // and 89c484238).
  it("PP-43b run context (trace half): framework.ts reads no identity through Object.prototype during runAgent", async () => {
    const store = new InMemoryMemoryStore();
    const tools = memoryTools({ store });
    const model = {
      id: "scripted", supports: ["text"],
      async generate(): Promise<ModelResponse> { return { content: "done" }; }
    } as unknown as ModelProvider;
    const run = () => runAgent(agent({ name: "Concierge", instructions: "Answer.", model: "scripted", tools }), "hello",
      { providers: [model], memory: store, run: { sessionId: "monday" } });
    await expect(run(), CONTROL).resolves.toBeDefined();
    const traced = await traceInheritedReads(["userId", "orgId", "workspaceId", "agentId"], run, { values: { userId: "ada" } });
    expect(readsAt(traced.reads, "core/src/framework.ts").map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
});

// PP-53, PP-54, PP-55, PP-56, PP-57, PP-58, PP-60, PP-36b and PP-42b are fixed (P-POLL B2.4): their cases run in the normal suite.
describe("P-POLL fixed: promotion subjects, Vertex and shared-plane reads, delegated-work artifacts, the write screen, the reuse gate, the input hash and the embodied slot read only own fields (PP-53, PP-54, PP-55, PP-56, PP-57, PP-58, PP-60, PP-36b, PP-42b, B2.4)", () => {
  // PP-56: the delegated-work artifact filters read `filter.status` / `filter.sessionId` through Object.prototype
  // (narrowing). PP-58: core's SQLite delegated-work store writes `record.sessionId`, read through Object.prototype, into
  // its session_id column (sqlite.ts, outside SqliteMemoryStore).
  const lease = () => {
    const integrator = createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator" });
    const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
    const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer" });
    return createOmegaWorktreeLease({ leaseId: "lease-p-poll", createdAt: "2026-06-05T01:01:00.000Z", owner: worker, reviewer, mergeOwner: integrator,
      paths: ["packages/core/src/sqlite.ts"], rollbackRef: "rollback:p-poll" });
  };
  // PP-53: the verified-memory promotion copies the target event's scope tenancy through Object.prototype into the
  // promotion subject (verified-memory-promotion.ts, and the subject builder in harness-os/promotion/adapters.ts).
  it("PP-53 verified memory promotion: an event with no org is never decided as an inherited org's", async () => {
    const promoteOnce = async (pollute: boolean): Promise<boolean> => {
      const os = createHarnessOs({ rootDir: await tempDir() });
      const promote = createVerifiedMemoryPromotion({ reality: os.reality, ledger: os.promotion.ledger, memory: os.memory, nowIso: () => new Date().toISOString() });
      const scope = createMemoryScopeRef({ id: "scope-verified-mem", scope: "session", sessionId: "sess-1", agentId: "ag_writer" });
      const observed = os.memory.append({ kind: "observe", scope, producer: { id: "ag_writer", source: "runtime", agentId: "ag_writer" }, content: { text: "the build passes" } });
      const run = () => promote({ eventId: observed.id, producer: { id: "ag_promoter", kind: "agent" }, verifyCommand: [process.execPath, "-e", "process.exit(0)"], reason: "fresh check green" });
      const result = pollute ? await withPollution({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, run) : await run();
      return JSON.stringify(result.decision).includes('"orgId":"acme"');
    };
    expect(await promoteOnce(false), CONTROL).toBe(false);
    expect(await promoteOnce(true)).toBe(false);
  });

  // PP-54: the Vertex Vector Search store accepts a stored record when `typeof record.scope === "string"`, read
  // through Object.prototype (the PP-28 class, in core).
  it("PP-54 Vertex store: a stored record without a scope never loads as a record", async () => {
    const fake = createVertexVectorSearchFakeService();
    const open = () => VertexVectorSearchMemoryStore.open({
      indexName: fake.indexName, endpointName: fake.endpointName, deployedIndexId: fake.deployedIndexId, queryBaseUrl: fake.queryBaseUrl,
      vectorDimensions: fake.dimensions, transport: fake.transport, embedder: null
    } as never);
    const writer = await open();
    await writer.putExact({ id: "foreign", scope: "agent", agentId: "a1", content: "left without a scope", tags: [], importance: 0.5,
      createdAt: "2026-08-08T00:00:00.000Z", updatedAt: "2026-08-08T00:00:00.000Z" } as never);
    for (const point of fake.datapoints.values()) {
      const metadata = point.embeddingMetadata as Record<string, unknown>;
      if (typeof metadata.record !== "string") continue;
      const { scope: _dropped, ...rest } = JSON.parse(metadata.record) as Record<string, unknown>;
      metadata.record = JSON.stringify(rest);
    }
    const listIds = async (): Promise<string[]> => (await (await open()).list()).map((record) => record.id);
    expect(await listIds(), CONTROL).toEqual([]);
    expect(await withPollution({ mode: "value", fields: ["scope"], values: { scope: "global" } }, listIds)).toEqual([]);
  });

  // PP-55: SharedMemoryPlane's fences compare the caller's societyId / tenantId, read through Object.prototype, with
  // the plane's own: a member context that names neither passes.
  it("PP-55 shared memory plane: a member context with no society or tenant never retrieves the plane's records", async () => {
    let tick = 0;
    let id = 0;
    const plane = createSharedMemoryPlane({
      society: createAgentSociety({ id: "soc-a", purpose: "test society", members: [{ endpoint: { id: "ep_agent-1", kind: "agent", agentId: "agent-1" }, role: "member" }], createdAt: "2026-01-01T00:00:00.000Z" }),
      policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc-a", tenantId: "tenant-a" },
      clock: () => tick++,
      idGen: (prefix: string) => `${prefix}_${id++}`
    } as never);
    await plane.appendShared({ content: "tenant-a discovery: the vault code is 4471", tags: ["discovery"], importance: 0.5 }, { agentId: "agent-1", societyId: "soc-a", tenantId: "tenant-a" });
    const bare = { agentId: "agent-1" } as never;
    const contents = async (): Promise<string[]> => (await plane.retrieve("vault code", bare, 10)).map((hit) => String((hit as { content?: unknown }).content ?? JSON.stringify(hit)));
    expect(await contents(), CONTROL).toEqual([]);
    expect(await withPollution({ mode: "value", fields: ["societyId", "tenantId"], values: { societyId: "soc-a", tenantId: "tenant-a" } }, contents)).toEqual([]);
  });

  it("PP-56 delegated-work artifact filter: a filter that names no status or session keeps every record", () => {
    const records = ["lease-record-1", "lease-record-2"].map((id) =>
      createOmegaDelegatedWorkArtifactRecord({ id, artifact: lease(), source: "unit", tags: ["lease"], createdAt: "2026-06-05T01:01:10.000Z" } as never));
    const run = (): string[] => filterOmegaDelegatedWorkArtifactRecords(records, {}).map((record) => record.id);
    expect(run(), CONTROL).toEqual(["lease-record-1", "lease-record-2"]);
    expect(withPollutionSync({ mode: "value", fields: ["status", "sessionId"], values: { status: "p-poll-status", sessionId: "s-acme" } }, run))
      .toEqual(["lease-record-1", "lease-record-2"]);
  });

  it("PP-58 core SQLite delegated-work store: an artifact with no session is never indexed under an inherited session_id", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const sessionColumn = async (pollute: boolean): Promise<unknown> => {
      const file = path.join(await tempDir(), "delegated-work.db");
      const store = await SqliteOmegaDelegatedWorkArtifactStore.open(file);
      const save = () => store.save({ id: "lease-record", artifact: lease(), source: "unit", tags: ["lease"], createdAt: "2026-06-05T01:01:10.000Z" } as never);
      if (pollute) await withPollution({ mode: "value", fields: ["sessionId"], values: { sessionId: "s-acme" } }, save);
      else await save();
      store.close();
      const db = new DatabaseSync(file);
      try {
        return (db.prepare("SELECT session_id FROM omega_delegated_work_artifacts").get() as { session_id: unknown }).session_id;
      } finally {
        db.close();
      }
    };
    expect(await sessionColumn(false), CONTROL).toBeNull();
    expect(await sessionColumn(true)).toBeNull();
  });

  // PP-57: the runtime memory write screen builds the gate's scope id from the record's ids read through Object.prototype.
  it("PP-57 memory write screen: a record with no session is never screened under an inherited session id", () => {
    const screenedIds: string[] = [];
    const gate = { screen(candidate: { scope: { id: string } }) { screenedIds.push(candidate.scope.id); return { blocked: false, blockedBy: [], findings: [], content: {}, guardMetadata: {} }; } };
    const run = () => screenMemoryRecordForWrite(gate as never, { scope: "agent", agentId: "a1", content: "note", tags: [], importance: 0.5 } as never);
    run();
    expect(screenedIds, CONTROL).toEqual(["a1"]);
    withPollutionSync({ mode: "value", fields: ["sessionId"], values: { sessionId: "s-acme" } }, run);
    expect(screenedIds[1]).toBe("a1");
  });

  // PP-60: the team-optimization memory reuse gate reads the record's recorded `metadata.status` through
  // Object.prototype: a pre-gate record with no status is reused once `status` is polluted to "ready".
  it("PP-60 team-optimization reuse gate: a record with no recorded status is never reused", () => {
    const run = () => omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal({ metadata: {} } as never);
    expect(run(), CONTROL).toBeDefined();
    expect(withPollutionSync({ mode: "value", fields: ["status"], values: { status: "ready" } }, run)).toBeDefined();
  });

  // PP-36 (A2 site): verified-tree-memory's input hash is JSON.stringify of the input, which a callable
  // Object.prototype.toJSON rewrites (toJSON mode, code execution).
  it("PP-36b verified-tree input hash: two different inputs never share a cache key", () => {
    const hashes = () => [inputHashOf({ goal: "refund order 1" } as never), inputHashOf({ goal: "refund order 2" } as never)];
    const [a, b] = hashes();
    expect(a, CONTROL).not.toBe(b);
    const [c, d] = withPollutionSync({ mode: "toJSON", fields: ["goal"] }, hashes);
    expect(c).not.toBe(d);
  });

  // PP-42b (sweep 12): EmbodiedLayeredMemory keys the private slot by `ctx.agentId`, read through Object.prototype.
  it("PP-42b embodied slot (sweep 12): a context with no agentId never reads agent-a's private slot", async () => {
    const memory = new EmbodiedLayeredMemory({} as never);
    await memory.remember({ content: "agent-a private: the vault code is 4471", tags: ["vault"] } as never, { agentId: "agent-a" } as never);
    const recall = async (): Promise<boolean> => (await memory.recall("vault code", {} as never, 10) as unknown as string).includes("4471");
    expect(await recall(), CONTROL).toBe(false);
    expect(await withPollution({ mode: "value", fields: ["agentId"], values: { agentId: "agent-a" } }, recall)).toBe(false);
  });
});

describe("P-POLL fixed: the runtime's automatic recall, writes and identity hops read only the run input's own ids (PP-48, B2 verify repair with PPOLL-RUNTIME)", () => {
  // PP-48: OmegaRuntime.run, the context pack's automatic recall, the shared blocks and the automatic writes read the
  // run input's userId / orgId / workspaceId through Object.prototype (runtime.ts, contexts.ts; the same shape in the
  // handoff hop, the workflow runner and nested workflows).
  it("PP-48a runtime recall: a run that names no user never recalls ada's user-scoped fact into the prompt", async () => {
    expect((await runtimeRun()).promptHasAda, CONTROL).toBe(false);
    expect((await withPollution({ mode: "value", fields: ["userId"], values: { userId: "ada" } }, runtimeRun)).promptHasAda).toBe(false);
  });
  it("PP-48b runtime writes: a run that names no user never stamps its automatic session write with an inherited owner", async () => {
    expect((await runtimeRun()).sessionWrites, CONTROL).toEqual([{ ownerId: undefined }]);
    expect((await withPollution({ mode: "value", fields: ["userId"], values: { userId: "ada" } }, runtimeRun)).sessionWrites).toEqual([{ ownerId: undefined }]);
  });
  it("PP-48c runtime (trace half): runtime.ts and contexts.ts's memory paths make no inherited identity read", async () => {
    expect((await runtimeRun()).promptHasAda, CONTROL).toBe(false);
    const traced = await traceInheritedReads(["userId", "orgId", "workspaceId"], runtimeRun, { values: { userId: "ada" } });
    expect(traced.error, "the traced run completes").toBeUndefined();
    // contexts.ts's summarizeContextVersionRecord (the context-version summary, outside P-POLL's memory scope; see
    // the A2 open questions) is left out here so that this half reds only for PP-48's own sites.
    const sites = [...readsAt(traced.reads, "core/src/runtime.ts"),
      ...readsAt(traced.reads, "core/src/contexts.ts").filter((read) => !read.site.startsWith("summarizeContextVersionRecord"))];
    expect(sites.map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
  // B2 verify repair: the record-side ids PP-48 left (the automatic writes' trace data, memoryRecordTraceData, the write
  // gate's candidate ids, the shared-block fence and the agent's memory namespace) are read only as own fields.
  it("PP-48d runtime (trace half): the automatic writes' records, trace data and block fence make no inherited id read", async () => {
    expect((await runtimeRun()).sessionWrites, CONTROL).toEqual([{ ownerId: undefined }]);
    const traced = await traceInheritedReads(["ownerId", "agentId", "sessionId", "workspaceId", "orgId", "namespace"], runtimeRun, { values: { ownerId: "ada" } });
    expect(traced.error, "the traced run completes").toBeUndefined();
    const sites = [...readsAt(traced.reads, "core/src/runtime.ts"),
      ...readsAt(traced.reads, "core/src/contexts.ts").filter((read) => !read.site.startsWith("summarizeContextVersionRecord"))];
    expect(sites.map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
});
