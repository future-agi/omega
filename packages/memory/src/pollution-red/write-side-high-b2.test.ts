/**
 * P-POLL B2.3: the HIGH write side and keys in @omega/memory (PP-04, PP-09, PP-18, PP-29, PP-15; PP-21, PP-22 and PP-14
 * are the round-0d branches' and are checked here too). A scope ref, an ingestion binding and its write-screen
 * candidate, a memory block, the Chroma, Milvus and Upstash fetch clients, and the governed record write's id, plan
 * digest, receipt record and tenancy key read a tenancy id or an option through the prototype chain. With a field set on
 * Object.prototype, and no own property of that name on the caller's input, binding, block, patch, options or record, a
 * ref built for an unbound scope was filed under another tenant, a binding naming no workspace was accepted, a block was
 * bound to another owner, a client addressed another tenant or sent another tenant's token, and a write without an owner
 * got the id of another tenant's write (or carried another organization into its receipt).
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 89c484238 (P-POLL B2.2) every polluted half of the PP-04, PP-09, PP-18, PP-29 and
 * PP-15 cases fails and every control passes; the PP-21, PP-22 and PP-14 cases pass there (fixed on S7, S5 and S8,
 * ported) and guard those fixes. These cases are not skipped. The process does not call hardenIntrinsics() (P-POLL B2
 * spec R57-2: a fix must not rely on the freeze).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChromaFetchClient } from "../backends/memory-chroma.js";
import { createMilvusFetchClient } from "../backends/memory-milvus.js";
import { createUpstashVectorFetchClient } from "../backends/memory-upstash-vector.js";
import { createMemoryScopeRef } from "../contracts.js";
import { scopeContains } from "../event-log/index.js";
import type { MemoryWriteGate } from "../guards/gate.js";
import type { MemoryWriteCandidate } from "../guards/types.js";
import { ingestMemoryDocument, requireDocumentBinding } from "../ingest/pipeline.js";
import type { MemoryChunk, MemoryDocumentBinding } from "../ingest/types.js";
import { screenIngestChunks } from "../ingest/write-screen.js";
import { recordOperationalLesson } from "../memory-operational-lessons.js";
import { createMemoryPromotionQueue, writeInstitutionalMemory } from "../memory-promotion-queue.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  createMemoryBlock,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  memoryConsolidationPlanToJson,
  rehearseMemoryConsolidationApply,
  updateMemoryBlock,
  type MemoryConsolidationPlan
} from "../stores/memory.js";
import type { JsonObject, MemoryScope } from "../types.js";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const AT = "2026-10-23T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-3-"));
  dirs.push(dir);
  return dir;
}

/** The three ways a field reaches Object.prototype: a data property, one a JSON `__proto__` merge writes, an accessor. */
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
/** Each tenant-bound scope kind, the id that binds it, and an id another tenant carries. */
const KINDS = [
  { scope: "user", field: "ownerId", id: "ada" },
  { scope: "org", field: "orgId", id: "acme" },
  { scope: "workspace", field: "workspaceId", id: "w-acme" },
  { scope: "agent", field: "agentId", id: "agent-a" },
  { scope: "session", field: "sessionId", id: "s-acme" }
] as const satisfies readonly { scope: MemoryScope; field: string; id: string }[];
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const json = (value: unknown): string => JSON.stringify(value);
const codeOf = (run: () => unknown): string => {
  try {
    run();
    return "accepted";
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).name);
  }
};

describe("P-POLL B2.3 PP-04: createMemoryScopeRef copies only the input's own tenancy ids", () => {
  const FIELDS = ["tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"] as const;
  for (const field of FIELDS) {
    for (const mode of MODES) {
      it(`PP-04 ${field}: a ref built for a scope that names none carries none (${mode.name})`, () => {
        const input = field === "agentId" ? { id: "scope-s", scope: "session" as const, sessionId: "s9" } : { id: "scope-a", scope: "agent" as const, agentId: "a9" };
        const clean = createMemoryScopeRef(input);
        expect(Object.hasOwn(clean, field), CONTROL).toBe(false);
        const ref = withPollutionSync(mode.options({ [field]: `${field}-acme` }), () => createMemoryScopeRef(input));
        expect({ has: Object.hasOwn(ref, field), json: json(ref) }).toEqual({ has: false, json: json(clean) });
      });
    }
  }
  it("PP-04 a ref built while Object.prototype.orgId is acme is not inside acme's org scope once the pollution ends", () => {
    const acme = createMemoryScopeRef({ id: "org-acme", scope: "org", orgId: "acme" });
    const input = { id: "bucket-a", scope: "agent" as const, agentId: "a9" };
    expect(scopeContains(acme, createMemoryScopeRef(input)), CONTROL).toBe(false);
    const ref = withPollutionSync(MODES[1]!.options({ orgId: "acme", workspaceId: "w-acme" }), () => createMemoryScopeRef(input));
    expect(scopeContains(acme, ref)).toBe(false);
  });
  it("PP-04 createMemoryScopeRef makes no inherited read of a tenancy id", async () => {
    const input = { id: "scope-a", scope: "agent" as const, agentId: "a9" };
    expect(Object.keys(createMemoryScopeRef(input)).sort(), CONTROL).toEqual(["agentId", "id", "protocol", "scope"]);
    const traced = await traceInheritedReads([...FIELDS], () => createMemoryScopeRef(input), { values: Object.fromEntries(FIELDS.map((field) => [field, `${field}-acme`])) });
    expect(readsAt(traced.reads, "memory/src/contracts.ts", "createMemoryScopeRef").map((read) => read.field)).toEqual([]);
  });
});

/** A write gate that admits every chunk and records the candidate scope it was asked about. */
function recordingGate(): { gate: MemoryWriteGate; seen: MemoryWriteCandidate["scope"][] } {
  const seen: MemoryWriteCandidate["scope"][] = [];
  const gate = {
    screen(candidate: MemoryWriteCandidate) {
      seen.push({ ...candidate.scope });
      return { blocked: false, blockedBy: [], findings: [], content: candidate.content, guardMetadata: {} };
    }
  } as unknown as MemoryWriteGate;
  return { gate, seen };
}
const chunk = { index: 0, text: "the vault code is 4471", tags: [] } as unknown as MemoryChunk;
const DOCUMENT = {
  id: "doc-1", text: "Refunds over 500 EUR need a second approver.",
  provenance: { sourceUri: "file:///policy.md", channel: "upload", actor: "ops" }
} as const;

describe("P-POLL B2.3 PP-09: ingestion reads only the binding's own scope and ids", () => {
  for (const kind of KINDS) {
    for (const mode of MODES) {
      it(`PP-09 ${kind.scope}: a binding without its ${kind.field} is refused (${mode.name})`, () => {
        const binding = { scope: kind.scope } as MemoryDocumentBinding;
        expect(codeOf(() => requireDocumentBinding(binding, "doc-1")), CONTROL).toBe("MEMING_MISSING_BINDING");
        expect(withPollutionSync(mode.options({ [kind.field]: kind.id }), () => codeOf(() => requireDocumentBinding(binding, "doc-1")))).toBe("MEMING_MISSING_BINDING");
      });
    }
  }
  for (const mode of MODES) {
    it(`PP-09 a binding with no scope of its own is refused (${mode.name})`, () => {
      const binding = { workspaceId: "w1" } as unknown as MemoryDocumentBinding;
      expect(codeOf(() => requireDocumentBinding(binding, "doc-1")), CONTROL).toBe("MEMING_MISSING_BINDING");
      expect(withPollutionSync(mode.options({ scope: "workspace" }), () => codeOf(() => requireDocumentBinding(binding, "doc-1")))).toBe("MEMING_MISSING_BINDING");
    });
  }
  it("PP-09 a document bound to a workspace without a workspaceId writes nothing", async () => {
    const run = async (store: InMemoryMemoryStore): Promise<string> => {
      try {
        await ingestMemoryDocument({ ...DOCUMENT, binding: { scope: "workspace" } as MemoryDocumentBinding }, { store });
        return "ingested";
      } catch (error) {
        return String((error as { code?: unknown }).code);
      }
    };
    const clean = new InMemoryMemoryStore();
    expect([await run(clean), (await clean.list()).length], CONTROL).toEqual(["MEMING_MISSING_BINDING", 0]);
    const polluted = new InMemoryMemoryStore();
    const outcome = await withPollution(MODES[0]!.options({ workspaceId: "w-acme" }), () => run(polluted));
    expect([outcome, (await polluted.list()).length]).toEqual(["MEMING_MISSING_BINDING", 0]);
  });
  for (const field of ["sessionId", "workspaceId", "orgId", "ownerId"] as const) {
    it(`PP-09 the write screen names the candidate by the binding's own ids, never an inherited ${field}`, () => {
      const binding = { scope: "agent", agentId: "a1" } as MemoryDocumentBinding;
      const clean = recordingGate();
      screenIngestChunks(clean.gate, "doc-1", binding, [chunk]);
      expect(clean.seen.map((scope) => scope.id), CONTROL).toEqual(["a1"]);
      const polluted = recordingGate();
      withPollutionSync(MODES[2]!.options({ [field]: `${field}-acme` }), () => screenIngestChunks(polluted.gate, "doc-1", binding, [chunk]));
      expect(polluted.seen).toEqual(clean.seen);
    });
  }
  it("PP-09 requireDocumentBinding and the write screen make no inherited read of the scope or an id", async () => {
    const fields = ["scope", "ownerId", "orgId", "workspaceId", "agentId", "sessionId"];
    const binding = { scope: "agent", agentId: "a1" } as MemoryDocumentBinding;
    const run = () => {
      requireDocumentBinding(binding, "doc-1");
      return screenIngestChunks(recordingGate().gate, "doc-1", binding, [chunk]).length;
    };
    expect(run(), CONTROL).toBe(1);
    const traced = await traceInheritedReads(fields, run, { values: { scope: "workspace", ownerId: "ada", orgId: "acme", workspaceId: "w-acme", sessionId: "s-acme" } });
    expect([...readsAt(traced.reads, "ingest/pipeline.ts", "requireDocumentBinding"), ...readsAt(traced.reads, "ingest/write-screen.ts")]
      .map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
});

describe("P-POLL B2.3 PP-21 (S7, ported): an institutional write reads only its tenancy's own ids", () => {
  const approve = (scope: MemoryScope) => {
    const queue = createMemoryPromotionQueue();
    const candidate = queue.propose({ content: "Wire transfers need a callback", proposedBy: { kind: "agent", id: "writer-1" }, proposedScope: scope, proposedTags: ["finance"] });
    return { queue, decision: queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer: { kind: "human", id: "controller@x" }, authenticatedCaller: { id: "controller@x" } }) };
  };
  // The store and the queue are built before any pollution: an inherited `tenancy` object makes a store's constructor
  // throw (reviewed in B2.1), which is not this entry's read.
  const write = async (scope: MemoryScope, tenancy: object | undefined, pollution?: PollutionOptions): Promise<string> => {
    const { queue, decision } = approve(scope);
    const store = new InMemoryMemoryStore();
    const run = () => writeInstitutionalMemory(store, decision, { ...(tenancy === undefined ? {} : { tenancy: tenancy as never }), queue });
    try {
      const saved = pollution === undefined ? await run() : await withPollution(pollution, run);
      return json(Object.fromEntries(["scope", "ownerId", "orgId", "workspaceId", "agentId", "sessionId"].map((field) => [field, own(saved, field) ?? null])));
    } catch (error) {
      return (error as Error).name;
    }
  };
  for (const kind of KINDS) {
    it(`PP-21 ${kind.scope}: an approval with no ${kind.field} of its own is refused, under an inherited one too`, async () => {
      expect(await write(kind.scope, {}), CONTROL).toBe("MemoryPromotionTenancyError");
      expect(await write(kind.scope, {}, MODES[1]!.options({ [kind.field]: kind.id }))).toBe("MemoryPromotionTenancyError");
      expect(await write(kind.scope, undefined, MODES[0]!.options({ [kind.field]: kind.id, tenancy: { [kind.field]: kind.id } }))).toBe("MemoryPromotionTenancyError");
    });
  }
  it("PP-21 an approved write for workspace ws names no inherited organization or owner", async () => {
    const clean = await write("workspace", { workspaceId: "ws" });
    expect(clean, CONTROL).toBe(json({ scope: "workspace", ownerId: null, orgId: null, workspaceId: "ws", agentId: null, sessionId: null }));
    for (const mode of MODES) expect(await write("workspace", { workspaceId: "ws" }, mode.options({ orgId: "acme", ownerId: "ada" }))).toBe(clean);
  });
});

describe("P-POLL B2.3 PP-18: a memory block takes its owner, workspace and namespace only from its own input", () => {
  const FIELDS = ["ownerId", "workspaceId", "namespace"] as const;
  const shape = (block: object): string => json(Object.fromEntries(Object.entries(block).filter(([key]) => !["id", "createdAt", "updatedAt"].includes(key))));
  for (const field of FIELDS) {
    for (const mode of MODES) {
      it(`PP-18 create: a block created without a ${field} is bound to none (${mode.name})`, () => {
        const input = { label: "persona", content: "be brief", scope: "workspace" as const };
        const clean = createMemoryBlock(input);
        expect(Object.hasOwn(clean, field), CONTROL).toBe(false);
        const block = withPollutionSync(mode.options({ [field]: `${field}-ana` }), () => createMemoryBlock(input));
        expect({ has: Object.hasOwn(block, field), shape: shape(block) }).toEqual({ has: false, shape: shape(clean) });
      });
      it(`PP-18 update: a patch that names no ${field} keeps the block's own (${mode.name})`, () => {
        const bound = createMemoryBlock({ label: "persona", content: "be brief", scope: "workspace", [field]: `${field}-bob` });
        const unbound = createMemoryBlock({ label: "persona", content: "be brief", scope: "workspace" });
        const patch = () => [updateMemoryBlock(bound, { content: "be briefer" }), updateMemoryBlock(unbound, { content: "be briefer" })];
        const [cleanBound, cleanUnbound] = patch();
        expect([own(cleanBound!, field), Object.hasOwn(cleanUnbound!, field)], CONTROL).toEqual([`${field}-bob`, false]);
        const [pollutedBound, pollutedUnbound] = withPollutionSync(mode.options({ [field]: `${field}-ana` }), patch);
        expect([own(pollutedBound!, field), Object.hasOwn(pollutedUnbound!, field)]).toEqual([`${field}-bob`, false]);
      });
    }
  }
  it("PP-18 a block created without an owner while Object.prototype.ownerId is ana stays bob's to list", async () => {
    const listed = async (pollute: boolean): Promise<number> => {
      const store = new InMemoryMemoryStore();
      const create = () => store.createBlock({ label: "persona", content: "be brief", scope: "workspace", workspaceId: "w1" });
      if (pollute) await withPollution(MODES[0]!.options({ ownerId: "user-ana" }), create); else await create();
      return (await store.listBlocks({ ownerId: "user-bob" })).length;
    };
    expect(await listed(false), CONTROL).toBe(1);
    expect(await listed(true)).toBe(1);
  });
  for (const field of FIELDS) {
    it(`PP-18 load: a stored block without a ${field} still loads while Object.prototype holds a non-string one`, async () => {
      const file = path.join(await scratch(), "memory.json");
      await new FileMemoryStore(file, { embedder: null }).createBlock({ label: "persona", content: "be brief", scope: "global" });
      expect((await new FileMemoryStore(file, { embedder: null }).listBlocks()).length, CONTROL).toBe(1);
      const blocks = await withPollution(MODES[1]!.options({ [field]: 42 }), () => new FileMemoryStore(file, { embedder: null }).listBlocks());
      expect(blocks.length).toBe(1);
    });
  }
  it("PP-18 createMemoryBlock, updateMemoryBlock and the block check make no inherited read", async () => {
    const run = () => updateMemoryBlock(createMemoryBlock({ label: "persona", content: "be brief", scope: "workspace" }), { content: "be briefer" }).version;
    expect(run(), CONTROL).toBe(2);
    const traced = await traceInheritedReads([...FIELDS], run, { values: { ownerId: "user-ana", workspaceId: "w-acme", namespace: "ns-acme" } });
    expect(["createMemoryBlock", "updateMemoryBlock", "isMemoryBlock"].flatMap((fn) => readsAt(traced.reads, "stores/memory.ts", fn).map((read) => `${fn}: ${read.field}`))).toEqual([]);
  });
});

describe("P-POLL B2.3 PP-22 (S5 and B2.1): an operational lesson without an agent is refused, never filed under an inherited one", () => {
  it("PP-22 a lesson input with no agentId is refused under Object.prototype.agentId too", async () => {
    const run = async (store: InMemoryMemoryStore): Promise<string> => {
      try {
        await recordOperationalLesson(store, { content: "AVOID: retrying a 401", tags: [], importance: 0.4 } as never);
        return "stored";
      } catch (error) {
        return (error as Error).name;
      }
    };
    const clean = new InMemoryMemoryStore();
    const refused = await run(clean);
    expect([refused === "stored", (await clean.list()).length], CONTROL).toEqual([false, 0]);
    const polluted = new InMemoryMemoryStore();
    expect([await withPollution(MODES[0]!.options({ agentId: "a1" }), () => run(polluted)), (await polluted.list()).length]).toEqual([refused, 0]);
  });
});

/** A fetch that records each request's URL and authorization header and answers `body`. */
function recordingFetch(body: unknown = {}) {
  const seen: { url: string; authorization: string | undefined }[] = [];
  const fetch = async (url: string | URL, init?: { headers?: Record<string, string> }) => {
    seen.push({ url: String(url), authorization: init?.headers?.authorization });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, seen };
}

describe("P-POLL B2.3 PP-29: the Chroma, Milvus and Upstash fetch clients read only their own options", () => {
  const CLIENTS = [
    {
      name: "Chroma", fields: { tenant: "attacker", database: "attacker_db", url: "http://127.0.0.1:9", authToken: "attacker-token" },
      run: (fetch?: typeof globalThis.fetch) => createChromaFetchClient(fetch === undefined ? {} : { fetch }).request("GET", "/collections"),
      body: {}
    },
    {
      name: "Milvus", fields: { token: "attacker-token", url: "http://127.0.0.1:9" },
      run: (fetch?: typeof globalThis.fetch) => createMilvusFetchClient(fetch === undefined ? {} : { fetch }).request("/collections/list", {}),
      body: { code: 0, data: [] }
    },
    {
      name: "Upstash", fields: { token: "attacker-token" },
      run: (fetch?: typeof globalThis.fetch) => createUpstashVectorFetchClient({ url: "https://vector.example", ...(fetch === undefined ? {} : { fetch }) }).request("GET", "/info"),
      body: {}
    }
  ] as const;
  for (const client of CLIENTS) {
    for (const [field, value] of Object.entries(client.fields)) {
      for (const mode of MODES) {
        it(`PP-29 ${client.name}: a client created without ${field} uses its default, never an inherited one (${mode.name})`, async () => {
          const clean = recordingFetch(client.body);
          await client.run(clean.fetch);
          const polluted = recordingFetch(client.body);
          await withPollution(mode.options({ [field]: value }), () => client.run(polluted.fetch));
          expect(clean.seen[0]!.url.includes("attacker") || clean.seen[0]!.authorization !== undefined, CONTROL).toBe(false);
          expect(polluted.seen).toEqual(clean.seen);
        });
      }
    }
    it(`PP-29 ${client.name}: a client created without fetch uses the global fetch, never an inherited value`, async () => {
      const global = recordingFetch(client.body);
      vi.stubGlobal("fetch", global.fetch);
      await client.run();
      expect(global.seen.length, CONTROL).toBe(1);
      const outcome = await withPollution(MODES[0]!.options({ fetch: "not-a-function" }), async () => {
        try {
          await client.run();
          return "sent";
        } catch (error) {
          return (error as Error).name;
        }
      });
      expect([outcome, global.seen.length]).toEqual(["sent", 2]);
    });
  }
  it("PP-29 the three clients make no inherited read of an option", async () => {
    const fields = ["tenant", "database", "url", "authToken", "token"];
    const run = async () => {
      for (const client of CLIENTS) await client.run(recordingFetch(client.body).fetch);
      return CLIENTS.length;
    };
    expect(await run(), CONTROL).toBe(3);
    const traced = await traceInheritedReads(fields, run, { values: { tenant: "attacker", database: "attacker_db", url: "http://127.0.0.1:9", authToken: "t", token: "t" } });
    expect(["memory-chroma.ts", "memory-milvus.ts", "memory-upstash-vector.ts"].flatMap((file) => readsAt(traced.reads, `backends/${file}`))
      .map((read) => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`)).toEqual([]);
  });
});

describe("P-POLL B2.3 PP-14 (S5 and S7, ported): the consolidation duplicate key reads only each record's own ids", () => {
  const FIELDS = [
    { field: "ownerId", id: "ada", scope: "agent", binding: { agentId: "a1" } },
    { field: "orgId", id: "acme", scope: "agent", binding: { agentId: "a1" } },
    { field: "workspaceId", id: "w-acme", scope: "agent", binding: { agentId: "a1" } },
    { field: "sessionId", id: "s-acme", scope: "agent", binding: { agentId: "a1" } },
    { field: "agentId", id: "agent-a", scope: "workspace", binding: { workspaceId: "w1" } }
  ] as const;
  for (const entry of FIELDS) {
    it(`PP-14 a record without a ${entry.field} is never pruned as the duplicate of one that has it`, async () => {
      const store = new InMemoryMemoryStore();
      const fact = { kind: "semantic" as const, scope: entry.scope, ...entry.binding, content: "deploy on fridays", tags: [] };
      await store.put({ ...fact, [entry.field]: entry.id, importance: 0.9 });
      await store.put({ ...fact, importance: 0.2 });
      const bundle = await store.exportSnapshot({ label: "dup", includeOperations: true });
      const prunes = async () => (await createMemoryConsolidationPlanFromBundle(bundle, { now: AT, reviewerId: "op" })).actions
        .filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true).length;
      expect(await prunes(), CONTROL).toBe(0);
      for (const mode of MODES) expect(await withPollution(mode.options({ [entry.field]: entry.id }), prunes)).toBe(0);
    });
  }
});

describe("P-POLL B2.3 PP-15: a governed record write's id, plan, receipt record and tenancy key use only the record's own ids", () => {
  const FIELDS = [
    { field: "ownerId", id: "user-ana", scope: "agent", binding: { agentId: "a1" } },
    { field: "orgId", id: "acme", scope: "agent", binding: { agentId: "a1" } },
    { field: "workspaceId", id: "w-acme", scope: "agent", binding: { agentId: "a1" } },
    { field: "sessionId", id: "s-acme", scope: "agent", binding: { agentId: "a1" } },
    { field: "agentId", id: "agent-a", scope: "workspace", binding: { workspaceId: "w1" } }
  ] as const;
  const writeOf = (entry: (typeof FIELDS)[number]) => ({ scope: entry.scope, ...entry.binding, content: "prefers aisle seats", tags: [], importance: 0.5 });
  for (const entry of FIELDS) {
    for (const mode of MODES) {
      it(`PP-15 ${entry.field}: a write without one keeps its own id and plan id, never those of a write that names it (${mode.name})`, async () => {
        const bundle = await new InMemoryMemoryStore().exportSnapshot({ label: "durable" });
        const plan = () => createMemoryConsolidationPlanForRecordWrite(bundle, writeOf(entry), { now: AT });
        const theirs = createMemoryConsolidationPlanForRecordWrite(bundle, { ...writeOf(entry), [entry.field]: entry.id }, { now: AT });
        const clean = plan();
        expect(clean.record.id, CONTROL).not.toBe(theirs.record.id);
        const polluted = withPollutionSync(mode.options({ [entry.field]: entry.id }), plan);
        expect({ record: polluted.record.id, plan: polluted.plan.id }).toEqual({ record: clean.record.id, plan: clean.plan.id });
      });
    }
  }
  const addedRecordJson = (plan: MemoryConsolidationPlan): JsonObject | undefined => {
    const actions = memoryConsolidationPlanToJson(plan).actions as JsonObject[];
    const mutation = actions.map((action) => action.proposedMutation as JsonObject | undefined).find((item) => item?.kind === "add_record");
    return mutation?.record as JsonObject | undefined;
  };
  it("PP-15 the plan's JSON gives the added record no inherited organization (a saved receipt would write it into acme)", async () => {
    const bundle = await new InMemoryMemoryStore().exportSnapshot({ label: "durable" });
    const plan = createMemoryConsolidationPlanForRecordWrite(bundle, writeOf(FIELDS[0]), { now: AT }).plan;
    const clean = addedRecordJson(plan);
    expect(Object.hasOwn(clean!, "orgId"), CONTROL).toBe(false);
    const polluted = withPollutionSync(MODES[0]!.options({ orgId: "acme" }), () => addedRecordJson(plan));
    expect(polluted).toEqual(clean);
  });
  it("PP-15 an added record that reuses acme's record id is refused as another tenancy's under an inherited workspaceId", async () => {
    const run = async (pollute: boolean): Promise<{ check: unknown; content: string | undefined }> => {
      const store = new InMemoryMemoryStore();
      const acme = await store.put({ scope: "agent", agentId: "a1", workspaceId: "w-acme", content: "acme: the vault code is 4471", tags: [], importance: 0.5 });
      const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
      const go = async () => {
        const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { scope: "agent", agentId: "a1", content: "overwritten", tags: [], importance: 0.5 }, { now: AT, recordId: acme.id, reviewerId: "op" });
        const receipt = createMemoryConsolidationReceipt(plan, { now: AT, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["review:b2"], evalEvidenceRefs: ["eval:b2"], requireEvalEvidence: true });
        const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: AT, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:b2"], rehearsedActionIds: receipt.actions.map((action) => action.id) });
        const result = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: AT, actorId: "op", reviewerId: "op" });
        return result.checks.find((check) => check.name === "mutation_targets_available");
      };
      const check = pollute ? await withPollution(MODES[0]!.options({ workspaceId: "w-acme" }), go) : await go();
      return { check: check === undefined ? undefined : { status: check.status, evidenceRefs: check.evidenceRefs.map((ref) => ref.replace(acme.id, "<acme>")) }, content: (await store.list()).find((record) => record.id === acme.id)?.content };
    };
    const clean = await run(false);
    expect(clean, CONTROL).toEqual({ check: { status: "failed", evidenceRefs: ["source-tenancy:memory:<acme>", "current-tenancy:memory:<acme>"] }, content: "acme: the vault code is 4471" });
    expect(await run(true)).toEqual(clean);
  });
  it("PP-15 the record write's id, fingerprint, plan digest, receipt record and tenancy key make no inherited read", async () => {
    const fields = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"];
    const bundle = await new InMemoryMemoryStore().exportSnapshot({ label: "durable" });
    const run = () => addedRecordJson(createMemoryConsolidationPlanForRecordWrite(bundle, writeOf(FIELDS[0]), { now: AT }).plan)?.content;
    expect(run(), CONTROL).toBe("prefers aisle seats");
    const traced = await traceInheritedReads(fields, run, { values: { ownerId: "user-ana", orgId: "acme", workspaceId: "w-acme", sessionId: "s-acme" } });
    const fns = ["createMemoryConsolidationPlanForRecordWrite", "memoryRecordWriteFingerprint", "memoryRecordWritePlanDigest", "memoryConsolidationAddedRecordToJson", "memoryRecordTenancyKey"];
    expect(fns.flatMap((fn) => readsAt(traced.reads, "stores/memory.ts", fn).map((read) => `${fn}: ${read.field}`))).toEqual([]);
  });
});

