/**
 * P-POLL B2.4: on a clean Object.prototype the MEDIUM and LOW fixes change nothing. A seeded fuzz drives every function
 * the B2.4 fix touched in @omega/memory (the event log's canonical hash and the mgmt canonical SHA-256, the event
 * stores' columns, producer stamp and revival, the record guard, snapshot / export / projection filters and the block
 * JSON, the operation log, supersession, lease review, reply promotion, the consolidation write check, migration and
 * conflict reviews, deletion receipts, the vendor stores' stored-document check, provenance, the ACL grant, compaction,
 * graph expansion, AWS SigV4, the reconciliation fingerprint, the eval ingest, the ground-truth and evidence receipts,
 * quarantine verdicts and status filters) and hashes every outcome, refusals and their messages included, into one
 * SHA-256 per family. The expected digests were printed by this file at 92d890d09 (P-POLL B2.3), before the fix; a
 * different digest means some id, hash, record, row, request or error changed for an input that holds its fields as
 * its own properties. Date is faked to one instant, and ids minted at random are numbered by first appearance.
 */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awsCanonicalRequest, signAwsRequestV4 } from "../backends/aws-sigv4.js";
import { SqliteVectorMemoryStore } from "../backends/memory-sqlite-vector.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  summarizeGroundTruthReceipt,
  validateGroundTruthReceipt
} from "../contracts.js";
import { ingestCorpus } from "../eval/ingest.js";
import { createMemoryEventLog, createMemoryPostgresEventStore, createMemorySqliteEventStore, hashCanonical } from "../event-log/index.js";
import { normalizeProducer } from "../event-log/validation.js";
import { createMemoryGraphIndex, MEMORY_GRAPH_UNGATED } from "../graph/index.js";
import { memoryDeletionReceiptToJson } from "../memory-deletion.js";
import { memoryQuarantineVerdict } from "../memory-quarantine.js";
import { reconcileMemory } from "../memory-reconciliation.js";
import { memoryRecordExplicitlyHumanAuthored } from "../memory-record-authorship.js";
import { MEMORY_SUPERSEDES_METADATA_KEY, supersededMemoryIds } from "../memory-supersession.js";
import { OMEGA_MEMORY_PROVENANCE_PROTOCOL, readMemoryProvenance, stampMemoryProvenance, summarizeMemoryProvenance } from "../memory-provenance.js";
import { compactLowValueMemories, exportScope, importBundle } from "../mgmt/index.js";
import { canonicalSha256, memoryScopeAuthorityKey } from "../mgmt/types.js";
import { createOmegaEvidenceProofReceipt } from "../proof-receipts.js";
import { createMemoryAcl } from "../service/acl.js";
import { createMemoryScopeTree } from "../service/scope-tree.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemorySnapshotBundleStore,
  createMemoryConflictReview,
  createMemorySnapshotMigrationReview,
  diffMemorySnapshotBundles,
  evaluateSharedMemoryLease,
  filterMemoryConsolidationReceipts,
  filterMemoryConsolidationRollbackApplyResults,
  isMemoryRecord,
  memoryRecordWithConsolidation
} from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";

/** The digests this file printed at 92d890d09 (P_POLL_B2_PRINT=1 prints the current ones). */
const EXPECTED: Readonly<Record<string, string>> = {
  canonicalHash: "81e600debb420fdcb7827dc52e09d55e08d9b41aecc79c014949aff3ede161a1",
  // Re-recorded for evlog2: a Postgres event store's append now also writes the chain-head anchor (one more recorded query).
  eventStores: "133f30b0ea55d40a223aaf1da9a22149615df55f1627ded17b89b37bc48b7c54",
  recordGuard: "92de4248c2ad712043dfe090589115e2c5cd802f9b87766d3778b24139c9db5e",
  // Re-recorded: the clock stands still here, and a file store gives each record a later time than the one before it. Only times, what is hashed from
  // them and the order by time changed.
  projection: "140290634dd672610e9dc4cb2fc5b39b7023dc297ff57dbcda0f22596146195a",
  operations: "8eec2d4807a2ff1822e93948a12f2f714def1e2ee59e4dc67f2bcaadf07fae5e",
  reviews: "0480291c6175f84ba4f82045d601d0246683a09499d5b3204115acb700bf147b",
  vendorStore: "cb33b3281f3b29b286ce86b757ab573510a6a85c90578755aa3ce04987930bc2",
  // Re-recorded for evidence integrity: an evidence proof receipt now records the sha256 of its canonical JSON.
  gatesAndKeys: "08acff1dd40754ada90dd9b1399a4a1d8b157b5161483f0a6ab26c15d0960284"
};

const FIXED = "2026-10-23T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-4-fuzz-"));
  dirs.push(dir);
  return dir;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
/** An optional field: absent, own `undefined`, or one of a few names (so values collide across inputs). */
function maybe(rand: () => number, target: Record<string, unknown>, field: string, values: readonly unknown[], absent = 0.45): void {
  const roll = rand();
  if (roll < absent) return;
  if (roll < absent + 0.07) target[field] = undefined;
  else target[field] = pick(rand, values);
}
const SCOPES = ["user", "org", "workspace", "agent", "session", "global"] as const;
const IDS: Readonly<Record<string, readonly string[]>> = {
  ownerId: ["ada", "bob"],
  orgId: ["acme", "globex"],
  workspaceId: ["w1", "w2"],
  agentId: ["a1", "a2"],
  sessionId: ["s1", "s2"]
};
const BINDING = { user: "ownerId", org: "orgId", workspace: "workspaceId", agent: "agentId", session: "sessionId" } as const;

class Digest {
  private readonly hash = createHash("sha256");
  add(value: unknown): void {
    this.hash.update(JSON.stringify(value === undefined ? "<undefined>" : value) + "\n");
    if (process.env.P_POLL_B2_DUMP) appendFileSync(process.env.P_POLL_B2_DUMP, JSON.stringify(value === undefined ? "<undefined>" : value) + "\n");
  }
  readonly tally = new Map<string, number>();
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: await run() });
      this.tally.set("ok", (this.tally.get("ok") ?? 0) + 1);
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
      const key = `${(error as Error).name}: ${String((error as Error).message).slice(0, 90)}`;
      this.tally.set(key, (this.tally.get(key) ?? 0) + 1);
    }
  }
  hex(): string {
    if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_TALLY ${JSON.stringify([...this.tally])}`);
    return this.hash.digest("hex");
  }
}
/** Ids minted at random (`mem_<uuid>`, `memop_...`), numbered by first appearance so the digest covers how they repeat. */
function numbered(value: unknown): unknown {
  const seen = new Map<string, string>();
  const text = JSON.stringify(value === undefined ? "<undefined>" : value).replace(/\b[a-z]+_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, (id) => {
    if (!seen.has(id)) seen.set(id, `<id${seen.size}>`);
    return seen.get(id)!;
  });
  return JSON.parse(text) as unknown;
}
function fakeDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(FIXED));
}
/** Minted ids (createId's crypto.randomUUID) count up from zero in each family, so ids and what hashes them repeat. */
function countedUuids(): void {
  let next = 0;
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
    const hex = (next++).toString(16).padStart(12, "0");
    return `00000000-0000-4000-8000-${hex}` as ReturnType<Crypto["randomUUID"]>;
  });
}
/** A random JSON value: nested objects and arrays, awkward keys (an own `__proto__` from JSON.parse, `constructor`, numeric), awkward numbers. */
function jsonValue(rand: () => number, depth: number): unknown {
  const roll = rand();
  if (depth <= 0 || roll < 0.35) {
    return pick(rand, ["", "acme", "Ada é中😀", "line\nbreak", 0, -0, 1.5, 1e21, -7, 1e-7, true, false, null]);
  }
  if (roll < 0.6) {
    const length = Math.floor(rand() * 4);
    const out: unknown[] = [];
    for (let index = 0; index < length; index += 1) out.push(rand() < 0.1 ? undefined : jsonValue(rand, depth - 1));
    return out;
  }
  const keys = ["b", "a", "orgId", "scope", "toString", "constructor", "10", "2", "Z", "é"];
  const out: Record<string, unknown> = {};
  const count = Math.floor(rand() * 5);
  for (let index = 0; index < count; index += 1) out[pick(rand, keys)] = rand() < 0.08 ? undefined : jsonValue(rand, depth - 1);
  if (rand() < 0.15) {
    // An own `__proto__` key, as JSON.parse makes one.
    return Object.assign(JSON.parse(`{"__proto__": ${JSON.stringify(jsonValue(rand, 0))}}`) as Record<string, unknown>, out);
  }
  return out;
}
/** A record a store accepts (or refuses), with a fixed id. */
function recordInput(rand: () => number, index: number, bound = true): Record<string, unknown> {
  const scope = pick(rand, SCOPES);
  const out: Record<string, unknown> = { id: `mem_fixed_${index}`, scope, content: pick(rand, ["deploy on fridays", "the deploy day is monday", "refunds need two approvers"]), tags: rand() < 0.5 ? [] : ["t"], importance: Math.round(rand() * 10) / 10, createdAt: FIXED, updatedAt: FIXED };
  for (const [field, names] of Object.entries(IDS)) maybe(rand, out, field, names);
  if (bound && scope !== "global") out[BINDING[scope]] = pick(rand, IDS[BINDING[scope]]!);
  if (rand() < 0.2) out.metadata = { provenance: { protocol: OMEGA_MEMORY_PROVENANCE_PROTOCOL, source: pick(rand, ["agent", "user"]), writtenAt: FIXED, ...(rand() < 0.5 ? { sessionId: "s1" } : {}) } };
  return out;
}
function blockInput(rand: () => number, index: number): Record<string, unknown> {
  const out: Record<string, unknown> = { id: `blk_${index}`, label: `block ${index}`, content: `block content ${index % 3}`, scope: pick(rand, ["agent", "workspace", "user", "global"]), agentIds: rand() < 0.5 ? [] : [pick(rand, ["a1", "a2"])], tags: [] };
  maybe(rand, out, "ownerId", IDS.ownerId!);
  maybe(rand, out, "workspaceId", IDS.workspaceId!);
  maybe(rand, out, "namespace", ["ns1", "ns2"]);
  return out;
}
/** Projection / export options: each filter absent, own `undefined` or named. */
function projectionOptions(rand: () => number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  maybe(rand, out, "scope", SCOPES, 0.6);
  maybe(rand, out, "agentId", IDS.agentId!, 0.6);
  maybe(rand, out, "ownerId", IDS.ownerId!, 0.6);
  maybe(rand, out, "workspaceId", IDS.workspaceId!, 0.6);
  maybe(rand, out, "namespace", ["ns1", "ns2"], 0.7);
  if (rand() < 0.2) out.includeOperations = rand() < 0.5;
  return out;
}

const families: Record<string, () => Promise<string>> = {
  // PP-02 and PP-05's toJSON half: the event hash and the mgmt canonical SHA-256 over awkward JSON, and whole chains.
  async canonicalHash() {
    const rand = mulberry32(0xb2401);
    const digest = new Digest();
    for (let index = 0; index < 1500; index += 1) {
      const value = jsonValue(rand, 4);
      await digest.addOutcome(() => [hashCanonical(value), canonicalSha256(value)]);
    }
    for (let index = 0; index < 200; index += 1) {
      const input: Record<string, unknown> = { id: pick(rand, ["s1", "s2"]), scope: pick(rand, ["agent", "session", "org", "workspace", "global"]) };
      for (const field of ["tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"]) maybe(rand, input, field, ["x", "y"], 0.6);
      await digest.addOutcome(() => memoryScopeAuthorityKey(createMemoryScopeRef(input as never)));
    }
    for (let run = 0; run < 40; run += 1) {
      const log = createMemoryEventLog({ now: () => FIXED });
      const scope = createMemoryScopeRef({ id: `scope-${run % 3}`, scope: "agent", agentId: "a1", ...(rand() < 0.5 ? { orgId: "acme" } : {}) });
      await digest.addOutcome(() => {
        for (let index = 0; index < 6; index += 1) {
          log.append({ id: `ev-${run}-${index}`, kind: "observe", scope, producer: { id: "worker", source: "learning", agentId: "a1" }, content: { text: `note ${index}`, extra: jsonValue(rand, 3) } as never, recordedAt: FIXED });
        }
        return [log.list().map((event) => [event.seq, event.eventHash, event.prevEventHash]), log.verifyChain()];
      });
    }
    return digest.hex();
  },

  // PP-07, PP-03, PP-08: the SQLite and Postgres event stores' columns, the producer stamp, revival and bundle import.
  async eventStores() {
    const rand = mulberry32(0xb2402);
    const digest = new Digest();
    const { DatabaseSync } = await import("node:sqlite");
    const dir = await scratch();
    for (let run = 0; run < 30; run += 1) {
      const input: Record<string, unknown> = { id: `scope-${run}`, scope: pick(rand, ["agent", "session", "org", "workspace", "user", "global"]) };
      for (const field of ["tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"]) maybe(rand, input, field, ["x", "y"], 0.5);
      const producer: Record<string, unknown> = { id: "worker", source: "learning" };
      maybe(rand, producer, "agentId", ["a1", "a2"]);
      maybe(rand, producer, "processId", ["p1"]);
      maybe(rand, producer, "name", ["Worker"]);
      await digest.addOutcome(() => normalizeProducer(producer as never));
      const file = path.join(dir, `events-${run}.db`);
      await digest.addOutcome(() => {
        const scope = createMemoryScopeRef(input as never);
        const log = createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath: file }), now: () => FIXED });
        log.append({ id: `ev-${run}`, kind: "observe", scope, producer: producer as never, content: { text: `note ${run}` }, recordedAt: FIXED });
        const db = new DatabaseSync(file);
        try {
          return db.prepare("SELECT * FROM omega_memory_events ORDER BY rowid").all();
        } finally {
          db.close();
        }
      });
      await digest.addOutcome(() => {
        const params: unknown[][] = [];
        const client = { query: (sql: string, values?: readonly unknown[]) => { params.push([sql.replace(/\s+/gu, " ").slice(0, 60), ...(values ?? [])]); return []; } };
        const log = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore({ client }), now: () => FIXED });
        log.append({ id: `ev-${run}`, kind: "observe", scope: createMemoryScopeRef(input as never), producer: producer as never, content: { text: `note ${run}` }, recordedAt: FIXED });
        return params;
      });
    }
    for (let run = 0; run < 12; run += 1) {
      const file = path.join(dir, `log-${run}.jsonl`);
      const writer = createMemoryEventLog({ filePath: file, now: () => FIXED });
      const scope = createMemoryScopeRef({ id: "scope-r", scope: "agent", agentId: "a1" });
      for (let index = 0; index < 3; index += 1) writer.append({ id: `ev-${run}-${index}`, kind: "observe", scope, producer: { id: "worker", source: "learning" }, content: { text: `n${index}` }, recordedAt: FIXED });
      const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
      const edited = lines.map((line) => {
        const event = JSON.parse(line) as Record<string, unknown>;
        if (rand() < 0.4) delete event.scope;
        else if (rand() < 0.2) event.scope = null;
        return JSON.stringify(event);
      });
      await writeFile(file, `${edited.join("\n")}\n`);
      await digest.addOutcome(() => createMemoryEventLog({ filePath: file, now: () => FIXED }).list().map((event) => [event.id, event.seq, event.scope.id]));
      const source = createMemoryEventLog({ now: () => FIXED });
      for (let index = 0; index < 3; index += 1) source.append({ id: `src-${run}-${index}`, kind: "observe", scope, producer: { id: "worker", source: "learning" }, content: { text: `b${index}` }, recordedAt: FIXED });
      await digest.addOutcome(() => {
        const bundle = JSON.parse(JSON.stringify(exportScope(source, scope))) as { events: Record<string, unknown>[] };
        for (const event of bundle.events) if (rand() < 0.3) delete event.scope;
        const sink = createMemoryEventLog({ now: () => FIXED });
        return numbered([importBundle(sink, bundle as never, { as: "restore", now: () => FIXED } as never), sink.list().map((event) => [event.kind, event.scope.id])]);
      });
    }
    return digest.hex();
  },

  // PP-13: the write-time binding guard (its refusal message) and isMemoryRecord.
  async recordGuard() {
    fakeDate();
    const rand = mulberry32(0xb2403);
    const digest = new Digest();
    for (let index = 0; index < 400; index += 1) {
      const input = recordInput(rand, index, rand() < 0.6);
      if (rand() < 0.1) input.workspaceId = pick(rand, [7, "", null]);
      if (rand() < 0.05) input.scope = pick(rand, ["team", 3]);
      await digest.addOutcome(async () => {
        const store = new InMemoryMemoryStore();
        const saved = await store.put(input as never);
        return numbered([saved, isMemoryRecord(saved)]);
      });
      await digest.addOutcome(() => isMemoryRecord(input));
    }
    return digest.hex();
  },

  // PP-17 (and PP-16's block JSON): snapshot, export, projection and block filters in the in-memory, file and bundle stores.
  async projection() {
    fakeDate();
    const rand = mulberry32(0xb2404);
    const digest = new Digest();
    const dir = await scratch();
    for (let run = 0; run < 40; run += 1) {
      const stores = [new InMemoryMemoryStore(), new FileMemoryStore(path.join(dir, `store-${run}.json`), { embedder: null })] as const;
      const records = Array.from({ length: 6 }, (_, index) => recordInput(rand, index));
      const blocks = Array.from({ length: 3 }, (_, index) => blockInput(rand, index));
      for (const store of stores) {
        for (const record of records) await store.put(record as never).catch(() => undefined);
        for (const block of blocks) await store.createBlock(block as never).catch(() => undefined);
      }
      for (let query = 0; query < 4; query += 1) {
        const options = projectionOptions(rand);
        for (const store of stores) {
          await digest.addOutcome(async () => {
            const projection = await store.project(options as never);
            const snapshot = await store.snapshot({ ...options, label: "fuzz" } as never);
            const bundle = await store.exportSnapshot({ ...options, label: "fuzz" } as never);
            const bundleStore = new MemorySnapshotBundleStore(bundle);
            const fromBundle = await bundleStore.exportSnapshot({ ...options, label: "fuzz" } as never);
            return numbered([projection.nodes, projection.edges, snapshot.records ?? null, bundle.records, bundle.blocks,
              (await store.listBlocks(options as never)).map((block) => block.id), fromBundle.records.map((record) => record.id),
              (await bundleStore.project(options as never)).nodes.length]);
          });
        }
      }
    }
    return digest.hex();
  },

  // PP-16: the operation log's actor and tenancy (put, temporal envelope, consolidation write, delete, blocks).
  async operations() {
    fakeDate();
    const rand = mulberry32(0xb2405);
    const digest = new Digest();
    const actors = [undefined, {}, { agentId: "a1" }, { userId: "ada" }, { agentId: "a2", userId: "bob", metadata: { via: "fuzz" } }];
    for (let run = 0; run < 60; run += 1) {
      const store = new InMemoryMemoryStore();
      await digest.addOutcome(async () => {
        const opts = (): Record<string, unknown> | undefined => {
          const actor = pick(rand, actors);
          return rand() < 0.2 ? undefined : actor === undefined ? {} : { actor };
        };
        const saved = await store.put(recordInput(rand, run) as never, opts() as never);
        await store.applyConsolidationWrite({ ...saved, tags: ["consolidated"] } as never, opts() as never);
        const block = await store.createBlock(blockInput(rand, run) as never, pick(rand, actors) as never);
        await store.updateBlock(block.id, { content: "updated" } as never, pick(rand, actors) as never);
        await store.delete(saved.id, opts() as never);
        return numbered((await store.listOperations()).map(({ id: _id, createdAt: _at, ...rest }) => rest));
      });
    }
    return digest.hex();
  },

  // PP-19, PP-20, PP-24, PP-25, PP-26, PP-27: supersession, lease review, reply promotion, the consolidation write
  // check, migration and conflict reviews, deletion receipts.
  async reviews() {
    fakeDate();
    const rand = mulberry32(0xb2406);
    const digest = new Digest();
    for (let run = 0; run < 120; run += 1) {
      const records = Array.from({ length: 4 }, (_, index) => recordInput(rand, index)) as unknown as MemoryRecord[];
      for (const record of records) if (rand() < 0.3) (record as { metadata?: unknown }).metadata = { [MEMORY_SUPERSEDES_METADATA_KEY]: [pick(rand, records).id] };
      await digest.addOutcome(() => [...supersededMemoryIds(records)].sort());
      const holder: Record<string, unknown> = { id: "holder" };
      maybe(rand, holder, "agentId", ["a1", "a2"]);
      await digest.addOutcome(() => evaluateSharedMemoryLease({
        lease: { id: "lease", issuer: { id: "issuer" }, holder, refs: records.map((record) => ({ kind: "memory", id: record.id })), permissions: ["read"], createdAt: FIXED },
        records, ...(rand() < 0.5 ? { actorAgentId: pick(rand, ["a1", "a2"]) } : {})
      } as never));
      const proposed = { ...recordInput(rand, 0), ...(rand() < 0.5 ? { id: records[0]!.id } : {}) };
      await digest.addOutcome(() => numbered(memoryRecordWithConsolidation(records[0]!, proposed as never)));
      const link = { id: "l1", sourceId: records[0]!.id, targetId: records[1]!.id, kind: "contradicts", weight: 1, createdAt: FIXED };
      await digest.addOutcome(() => numbered(createMemoryConflictReview({ records, blocks: [], links: [link] } as never)));
      const receipt: Record<string, unknown> = { protocol: "omega-memory-deletion/v0", recordId: "r1", deletedAt: FIXED, found: rand() < 0.5, deleted: rand() < 0.5, cascadedLinkIds: [], danglingLinkIds: [] };
      maybe(rand, receipt, "scope", SCOPES);
      maybe(rand, receipt, "provenance", [{ source: "agent" }]);
      await digest.addOutcome(() => memoryDeletionReceiptToJson(receipt as never));
    }
    for (let run = 0; run < 30; run += 1) {
      const store = new InMemoryMemoryStore();
      for (let index = 0; index < 5; index += 1) await store.put({ scope: "agent", agentId: "a1", content: `deploy note ${index}`, tags: [], importance: 0.5, ...(rand() < 0.5 ? { sessionId: pick(rand, ["s1", "s2"]) } : {}) } as never);
      await digest.addOutcome(async () => numbered((await store.search({ text: "deploy note", scopes: ["agent"], agentId: "a1", retrieval: { replyPromotion: true } } as never)).map((hit) => (hit as { record?: { id: string } }).record?.id ?? hit)));
      const before = await store.exportSnapshot({ label: "before" });
      await store.put(recordInput(rand, 9) as never).catch(() => undefined);
      const after = await store.exportSnapshot({ label: "after" });
      const diff = diffMemorySnapshotBundles(before, after);
      for (const item of [...diff.records.added, ...diff.records.changed] as unknown as { after?: Record<string, unknown> }[]) {
        if (item.after !== undefined && rand() < 0.5) {
          const { scope: _scope, ...rest } = item.after;
          item.after = rest;
        }
      }
      await digest.addOutcome(() => numbered(createMemorySnapshotMigrationReview(diff).findings));
    }
    return digest.hex();
  },

  // PP-28: a vendor store's stored-document check (sqlite-vector, whose loadAll is the same line in all 25).
  async vendorStore() {
    const rand = mulberry32(0xb2407);
    const digest = new Digest();
    const { DatabaseSync } = await import("node:sqlite");
    const dir = await scratch();
    for (let run = 0; run < 25; run += 1) {
      const file = path.join(dir, `vec-${run}.db`);
      await (await SqliteVectorMemoryStore.open(file)).close();
      const db = new DatabaseSync(file);
      for (let index = 0; index < 4; index += 1) {
        const document: Record<string, unknown> = { id: `doc-${index}`, content: `document ${index}`, tags: [], importance: 0.5, createdAt: FIXED, updatedAt: FIXED };
        maybe(rand, document, "scope", ["global", "agent", 7, null], 0.3);
        if (document.scope === "agent") document.agentId = "a1";
        db.prepare("INSERT INTO omega_memory_records (id, seq, document) VALUES (?, ?, ?)").run(`doc-${index}`, index + 1, JSON.stringify(document));
      }
      db.close();
      const store = await SqliteVectorMemoryStore.open(file);
      try {
        await digest.addOutcome(async () => (await store.list()).map((record) => [record.id, record.scope]));
      } finally {
        await store.close();
      }
    }
    return digest.hex();
  },

  // PP-23, PP-31/52 (the ACL grant), PP-32, PP-34, PP-35, PP-36, PP-37, PP-51, PP-59 and the quarantine verdict.
  async gatesAndKeys() {
    fakeDate();
    const rand = mulberry32(0xb2408);
    const digest = new Digest();
    for (let index = 0; index < 200; index += 1) {
      const provenance: Record<string, unknown> = { protocol: OMEGA_MEMORY_PROVENANCE_PROTOCOL, source: pick(rand, ["agent", "user", 3]), writtenAt: FIXED };
      maybe(rand, provenance, "sessionId", ["s1", 5]);
      maybe(rand, provenance, "writerAgentId", ["a1"]);
      const record = { id: "m1", scope: "agent", agentId: "a1", content: "n", tags: [], metadata: rand() < 0.8 ? { provenance } : {} };
      await digest.addOutcome(() => [readMemoryProvenance(record as never) ?? null, summarizeMemoryProvenance(record as never), memoryRecordExplicitlyHumanAuthored(record as never)]);
      const stampOptions: Record<string, unknown> = { now: () => FIXED };
      maybe(rand, stampOptions, "sessionId", ["s1"]);
      maybe(rand, stampOptions, "source", ["agent", "user"]);
      await digest.addOutcome(() => stampMemoryProvenance({ metadata: {} }, stampOptions as never));
      const headers: Record<string, string> = { host: "example.com" };
      for (const name of ["X-Amz-Target", "content-type", "token", "Constructor", "toString"]) if (rand() < 0.5) headers[name] = pick(rand, ["  a  b ", "v", ""]);
      await digest.addOutcome(() => awsCanonicalRequest(pick(rand, ["GET", "POST"]), "/p", "a=1", headers, "e3b0"));
      await digest.addOutcome(() => signAwsRequestV4({ method: "POST", url: pick(rand, ["https://example.com/x", "https://h.example.com:8182/q?b=2&a=1"]), headers, body: pick(rand, ["", "{}"]),
        region: "us-east-1", service: "neptune-db", credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-secret", ...(rand() < 0.5 ? { sessionToken: "t" } : {}) }, now: new Date(FIXED) } as never));
      const status: Record<string, unknown> = { reason: "fuzz" };
      maybe(rand, status, "status", ["pending", "rejected"]);
      await digest.addOutcome(() => memoryQuarantineVerdict(status as never));
      const filter: Record<string, unknown> = {};
      maybe(rand, filter, "status", ["applied", "blocked"]);
      const receipts = [{ id: "r1", status: "applied", generatedAt: FIXED }, { id: "r2", status: "blocked", generatedAt: FIXED }];
      await digest.addOutcome(() => [filterMemoryConsolidationReceipts(receipts as never, filter as never).map((receipt) => (receipt as { id: string }).id),
        filterMemoryConsolidationRollbackApplyResults(receipts as never, filter as never).map((receipt) => (receipt as { id: string }).id)]);
    }
    const contract = createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "medium", allowedOracleKinds: ["execution"], requiredEvidenceRefs: [] });
    for (let index = 0; index < 150; index += 1) {
      const verifier: Record<string, unknown> = { id: "exec", kind: "execution" };
      maybe(rand, verifier, "trustTier", ["strong", "medium", "weak"], 0.2);
      maybe(rand, verifier, "independent", [true, false], 0.2);
      const checks = [{ id: "c", status: pick(rand, ["passed", "failed", "warning"]), assertions: ["a"], evidenceRefs: [], ...(rand() < 0.3 ? { trustTier: "weak" } : {}) }];
      const input: Record<string, unknown> = { subject: { kind: "memory", id: "m1" }, contract, verifier, checks, generatedAt: FIXED };
      maybe(rand, input, "status", ["passed", "failed"], 0.7);
      await digest.addOutcome(() => {
        const receipt = createGroundTruthReceipt(input as never);
        return [receipt, summarizeGroundTruthReceipt(receipt), validateGroundTruthReceipt(JSON.parse(JSON.stringify(receipt)))];
      });
      const proof: Record<string, unknown> = { surface: "console", subject: { kind: "page", id: "p1" }, checks: checks.map(({ id, status }) => ({ id, status, assertions: ["renders"] })), generatedAt: FIXED };
      maybe(rand, proof, "status", ["passed", "failed"], 0.7);
      await digest.addOutcome(() => createOmegaEvidenceProofReceipt(proof as never));
    }
    for (let index = 0; index < 60; index += 1) {
      const tree = createMemoryScopeTree();
      for (const node of ["org:acme", "org:acme/team:finance", "org:acme/team:finance/agent:payroll"]) tree.addNode({ path: node });
      const acl = createMemoryAcl();
      const first: Record<string, unknown> = { node: "org:acme/team:finance", principalId: "intern", rights: ["read"], grantedBy: "admin", grantedAt: FIXED };
      maybe(rand, first, "inherited", [true, false]);
      const second: Record<string, unknown> = { node: "org:acme/team:finance", principalId: "intern", rights: ["write"], grantedBy: "admin", grantedAt: FIXED };
      maybe(rand, second, "inherited", [true, false]);
      await digest.addOutcome(() => [acl.grant(first as never), rand() < 0.5 ? acl.grant(second as never) : null, acl.evaluate(tree, "intern", "org:acme/team:finance/agent:payroll", "read")]);
    }
    for (let index = 0; index < 30; index += 1) {
      const records = Array.from({ length: 3 }, (_, n) => recordInput(rand, n)) as unknown as MemoryRecord[];
      await digest.addOutcome(() => numbered(reconcileMemory(records, { now: FIXED, idFactory: (prefix: string) => `${prefix}_fixed` } as never)));
      const log = createMemoryEventLog({ now: () => FIXED });
      const scope = createMemoryScopeRef({ id: "scope-c", scope: "agent", agentId: "a1" });
      for (let n = 0; n < 4; n += 1) log.append({ id: `c-${index}-${n}`, kind: "observe", scope, producer: { id: "worker", source: "learning" }, content: { text: `c${n}` }, recordedAt: new Date(Date.parse(FIXED) - n * 86_400_000).toISOString() });
      const policy: Record<string, unknown> = { decayAgeMs: pick(rand, [0, 86_400_000]), maxEvictions: pick(rand, [0, 2]) };
      maybe(rand, policy, "scope", [scope]);
      const options: Record<string, unknown> = { now: () => FIXED };
      maybe(rand, options, "dryRun", [true, false]);
      await digest.addOutcome(async () => numbered(await compactLowValueMemories(log, policy as never, options as never)));
      const index2 = createMemoryGraphIndex();
      await index2.ingest([{ id: "m1", text: "Ada Lovelace wrote the first program" }, { id: "m2", text: "Ada Lovelace met Babbage" }]);
      const expand: Record<string, unknown> = { visibility: MEMORY_GRAPH_UNGATED };
      maybe(rand, expand, "maxEvents", [0, 1, 5]);
      await digest.addOutcome(async () => numbered(await index2.expand("Ada Lovelace", expand as never)));
      const store = new InMemoryMemoryStore();
      const ingestOptions: Record<string, unknown> = { scope: pick(rand, ["global", "workspace", "user", "session"]), runId: "r1" };
      maybe(rand, ingestOptions, "workspaceId", ["w1"]);
      maybe(rand, ingestOptions, "ownerId", ["ada"]);
      maybe(rand, ingestOptions, "sessionId", ["s9"]);
      await digest.addOutcome(async () => {
        await ingestCorpus(store, [{ id: "i1", text: "Ada likes tea", sessionId: "s1" }, { id: "i2", text: "Bob likes coffee" }] as never, ingestOptions as never);
        return numbered(await store.list());
      });
    }
    return digest.hex();
  }
};

describe("P-POLL B2.4: a clean Object.prototype gives the same ids, hashes, rows, records, requests and errors as 92d890d09 (seeded fuzz)", () => {
  for (const [name, run] of Object.entries(families)) {
    it(`${name}: seeded cases hash to the digest recorded at 92d890d09`, async () => {
      assertObjectPrototypeClean();
      countedUuids();
      const digest = await run();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      expect(digest).toBe(EXPECTED[name]);
      assertObjectPrototypeClean();
    }, 120_000);
  }
});
