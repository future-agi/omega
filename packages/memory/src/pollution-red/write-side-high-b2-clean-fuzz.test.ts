/**
 * P-POLL B2.3: on a clean Object.prototype the own-property reads of the write side and keys change nothing. A seeded
 * fuzz drives every function the B2.3 fix touched in @omega/memory (scope refs, the ingestion binding and its write
 * screen, memory blocks and their load check, the Chroma, Milvus and Upstash fetch clients, the governed record write's
 * id, plan and receipt record, the duplicate key, and the apply's foreign-target check) and hashes every outcome,
 * refusals and their messages included, into one SHA-256 per family. The expected digests were printed by this file at
 * 89c484238 (P-POLL B2.2), before the fix; a different digest means some id, hash, record, request or error changed for
 * an input that names its fields as its own properties. Date is faked to one instant, and ids minted at random are
 * hashed by content.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChromaFetchClient } from "../backends/memory-chroma.js";
import { createMilvusFetchClient } from "../backends/memory-milvus.js";
import { createUpstashVectorFetchClient } from "../backends/memory-upstash-vector.js";
import { createMemoryScopeRef } from "../contracts.js";
import type { MemoryWriteGate } from "../guards/gate.js";
import type { MemoryWriteCandidate } from "../guards/types.js";
import { ingestMemoryDocument, requireDocumentBinding } from "../ingest/pipeline.js";
import type { MemoryChunk, MemoryDocumentBinding } from "../ingest/types.js";
import { screenIngestChunks } from "../ingest/write-screen.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  createMemoryBlock,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  memoryConsolidationPlanToJson,
  rehearseMemoryConsolidationApply,
  updateMemoryBlock
} from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";

/** The digests this file printed at 89c484238 (P_POLL_B2_PRINT=1 prints the current ones). */
// applyChecks re-pinned (ki5): a receipt that adds a record with no orgId to a store whose records name organizations is now blocked by receipt_records_name_org; with that check off the old digest 0e9f9136... is reproduced.
const EXPECTED: Readonly<Record<string, string>> = {
  scopeRef: "5fa3c96042ef573eef76484aa9142ad9a5e493965b9a4bc3787199bbb134949d",
  binding: "ef9194fc6948e301c5fc1bfa4b4b5af2a5237dc53d4fb4654b9b6ce97587060d",
  blocks: "bf84a028234023a657a408ddd0219faad85da4d767516991e31cb26103dab900",
  vendorClients: "597b7da540a3172dc15c4bd10b92610670e923430b28f95e9fb14da853bf2139",
  recordWrite: "3a07564b966e2481babe1e508f28ae435ed09a00b3ffa3ffcc496d223a116d06",
  duplicates: "ed8a9c1b198adf85678af2dcae5f649b53c531fcb9c7026d72c5aa684c43a36d",
  applyChecks: "3fcd293bf363b4cacb07b18644f28bbcbb266e7d74f151f899975057c44efe54"
};

const FIXED = "2026-10-23T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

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

/** An id field: absent, own `undefined`, own `null`, `""`, `"  "`, or one of a few names (so ids collide across inputs). */
function maybeId(rand: () => number, target: Record<string, unknown>, field: string, names: readonly string[]): void {
  const roll = rand();
  if (roll < 0.35) return;
  if (roll < 0.42) target[field] = undefined;
  else if (roll < 0.47) target[field] = null;
  else if (roll < 0.52) target[field] = "";
  else if (roll < 0.55) target[field] = "  ";
  else target[field] = pick(rand, names);
}
/** Like maybeId, without `null` and blanks, for inputs a store accepts. */
function maybeName(rand: () => number, target: Record<string, unknown>, field: string, names: readonly string[]): void {
  const roll = rand();
  if (roll < 0.45) return;
  if (roll < 0.52) target[field] = undefined;
  else target[field] = pick(rand, names);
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
  }
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: await run() });
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
    }
  }
  hex(): string {
    return this.hash.digest("hex");
  }
}
/** An object's own keys in order and their values: what a caller observes of a built object. */
const shape = (value: unknown, drop: readonly string[] = []): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value).filter(([key]) => !drop.includes(key)).map(([key, item]) => [key, item === undefined ? "<own undefined>" : item])
    : value;
function fakeDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(FIXED));
}
/** A record a store accepts, with a fixed id: its scope's binding id is named. */
function storable(rand: () => number, index: number): MemoryRecord {
  const scope = pick(rand, SCOPES);
  const out: Record<string, unknown> = { id: `mem_fixed_${index}`, scope, content: pick(rand, ["deploy on fridays", "Deploy  on Fridays", "refunds need two approvers"]), tags: rand() < 0.5 ? [] : ["t"], importance: Math.round(rand() * 10) / 10, createdAt: FIXED, updatedAt: FIXED };
  if (rand() < 0.3) out.kind = pick(rand, ["semantic", "procedural"]);
  for (const [field, names] of Object.entries(IDS)) maybeName(rand, out, field, names);
  if (scope !== "global") out[BINDING[scope]] = pick(rand, IDS[BINDING[scope]]!);
  return out as unknown as MemoryRecord;
}
function bundleOf(records: readonly MemoryRecord[]) {
  return createMemorySnapshotBundle({ snapshot: createMemoryVersionSnapshot({ records, blocks: [] }), records, blocks: [] });
}

function recordingGate(seen: unknown[]): MemoryWriteGate {
  return {
    screen(candidate: MemoryWriteCandidate) {
      seen.push(shape(candidate.scope));
      return { blocked: false, blockedBy: [], findings: [], content: candidate.content, guardMetadata: {} };
    }
  } as unknown as MemoryWriteGate;
}

const families: Record<string, () => Promise<string>> = {
  async scopeRef() {
    const rand = mulberry32(0xb2_31);
    const digest = new Digest();
    const FIELDS = ["tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"];
    for (let index = 0; index < 500; index += 1) {
      const input: Record<string, unknown> = { scope: pick(rand, SCOPES) };
      if (rand() < 0.95) input.id = pick(rand, ["scope-a", "  scope-b  ", ""]);
      if (rand() < 0.2) input.protocol = "omega-memory-scope-ref/custom";
      if (rand() < 0.2) input.metadata = { note: index };
      for (const field of FIELDS) maybeId(rand, input, field, [`${field}-1`, ` ${field}-2 `]);
      await digest.addOutcome(() => shape(createMemoryScopeRef(input as never)));
    }
    return digest.hex();
  },
  async binding() {
    const rand = mulberry32(0xb2_32);
    const digest = new Digest();
    for (let index = 0; index < 500; index += 1) {
      const binding: Record<string, unknown> = {};
      const roll = rand();
      // "toString", "constructor" and "__proto__" name Object.prototype members: the scope's required-id lookup keeps its
      // answer for them (the lookup table is the module's own constant; see requireDocumentBinding).
      if (roll < 0.9) binding.scope = pick(rand, [...SCOPES, "tenant", "toString", "constructor", "__proto__"]);
      else if (roll < 0.95) binding.scope = 7;
      for (const [field, names] of Object.entries(IDS)) maybeId(rand, binding, field, names);
      await digest.addOutcome(() => shape(requireDocumentBinding((rand() < 0.03 ? undefined : binding) as never, `doc-${index}`)));
    }
    const chunk = (text: string, index: number) => ({ index, text, tags: [] }) as unknown as MemoryChunk;
    for (let index = 0; index < 200; index += 1) {
      const scope = pick(rand, SCOPES);
      const binding: Record<string, unknown> = { scope };
      for (const [field, names] of Object.entries(IDS)) maybeName(rand, binding, field, names);
      if (scope !== "global") binding[BINDING[scope]] = pick(rand, IDS[BINDING[scope]]!);
      const seen: unknown[] = [];
      const gate = rand() < 0.2 ? undefined : recordingGate(seen);
      await digest.addOutcome(() => [screenIngestChunks(gate, `doc-${index}`, binding as unknown as MemoryDocumentBinding, [chunk("a", 0), chunk("b", 1)]).map((item) => item.text), seen]);
    }
    fakeDate();
    for (let index = 0; index < 60; index += 1) {
      const store = new InMemoryMemoryStore();
      const scope = pick(rand, SCOPES);
      const binding: Record<string, unknown> = { scope };
      for (const [field, names] of Object.entries(IDS)) maybeName(rand, binding, field, names);
      if (scope !== "global" && rand() < 0.85) binding[BINDING[scope]] = pick(rand, IDS[BINDING[scope]]!);
      await digest.addOutcome(async () => {
        const receipt = await ingestMemoryDocument({
          id: `doc-${index}`, text: "Refunds over 500 EUR need a second approver. Wire transfers need a callback.",
          provenance: { sourceUri: "file:///policy.md", channel: "upload", actor: "ops" }, binding: binding as never
        }, { store });
        return [receipt.chunkCount, receipt.stages, (await store.list()).map((record) => shape(record, ["id"]))];
      });
    }
    return digest.hex();
  },
  async blocks() {
    const rand = mulberry32(0xb2_33);
    const digest = new Digest();
    fakeDate();
    const blockFields = (target: Record<string, unknown>) => {
      for (const [field, names] of [["ownerId", ["ada", "bob"]], ["workspaceId", ["w1", "w2"]], ["namespace", ["ns1", "ns2"]]] as const) maybeName(rand, target, field, names);
    };
    for (let index = 0; index < 300; index += 1) {
      const input: Record<string, unknown> = { label: "persona", content: "be brief and kind", scope: pick(rand, SCOPES) };
      blockFields(input);
      if (rand() < 0.3) input.limit = pick(rand, [4, 100]);
      if (rand() < 0.3) input.agentIds = ["a1", "a1", "a2"];
      if (rand() < 0.2) input.description = "d";
      await digest.addOutcome(() => {
        const block = createMemoryBlock(input as never);
        const patch: Record<string, unknown> = {};
        if (rand() < 0.5) patch.content = "be briefer";
        blockFields(patch);
        if (rand() < 0.2) patch.limit = 3;
        return [shape(block, ["id"]), shape(updateMemoryBlock(block, patch as never), ["id"])];
      });
    }
    for (let index = 0; index < 20; index += 1) {
      const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-3-fuzz-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json");
      const store = new FileMemoryStore(file, { embedder: null });
      for (let n = 0; n < 3; n += 1) {
        const input: Record<string, unknown> = { label: `block ${n}`, content: "c", scope: pick(rand, SCOPES) };
        blockFields(input);
        await store.createBlock(input as never);
      }
      await digest.addOutcome(async () => (await new FileMemoryStore(file, { embedder: null }).listBlocks()).map((block) => shape(block, ["id"])));
    }
    return digest.hex();
  },
  async vendorClients() {
    const rand = mulberry32(0xb2_34);
    const digest = new Digest();
    for (let index = 0; index < 200; index += 1) {
      const seen: unknown[] = [];
      const fetch = async (url: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        seen.push([String(url), init?.method, init?.headers, init?.body]);
        return rand() < 0.2
          ? new Response("nope", { status: 503 })
          : new Response(JSON.stringify(rand() < 0.2 ? { code: 7, message: "bad" } : { code: 0, data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const options: Record<string, unknown> = {};
      if (rand() < 0.9) options.fetch = fetch;
      const client = pick(rand, ["chroma", "milvus", "upstash"] as const);
      if (rand() < 0.6) options.url = pick(rand, ["http://vec.local", "http://vec.local/", "http://vec.local//"]);
      if (client === "chroma") {
        maybeName(rand, options, "tenant", ["t1"]);
        maybeName(rand, options, "database", ["d1"]);
        maybeName(rand, options, "authToken", ["k1"]);
      } else {
        maybeName(rand, options, "token", ["k1", ""]);
      }
      await digest.addOutcome(async () => {
        if (options.fetch === undefined) return "no fetch given";
        if (client === "chroma") await createChromaFetchClient(options as never).request("POST", "/collections", { a: 1 });
        else if (client === "milvus") await createMilvusFetchClient(options as never).request("/collections/list", rand() < 0.5 ? undefined : { a: 1 });
        else await createUpstashVectorFetchClient(options as never).request("GET", "/info");
        return seen;
      });
    }
    return digest.hex();
  },
  async recordWrite() {
    const rand = mulberry32(0xb2_35);
    const digest = new Digest();
    fakeDate();
    for (let index = 0; index < 300; index += 1) {
      const records = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, offset) => storable(rand, index * 4 + offset));
      const bundle = bundleOf(records);
      const input: Record<string, unknown> = { scope: pick(rand, SCOPES), content: pick(rand, ["prefers aisle seats", "prefers \u{1F600} seats"]), tags: rand() < 0.5 ? [] : ["t"], importance: Math.round(rand() * 10) / 10 };
      for (const [field, names] of Object.entries(IDS)) {
        const roll = rand();
        if (roll < 0.45) continue;
        if (roll < 0.52) input[field] = undefined;
        else if (roll < 0.56) input[field] = null;
        else input[field] = pick(rand, [...names, "ws-\u{1F600}"]);
      }
      if (rand() < 0.2) input.kind = "semantic";
      if (rand() < 0.2) input.metadata = { note: index };
      if (rand() < 0.1) Object.assign(input, { id: records[0]!.id, createdAt: FIXED, updatedAt: FIXED });
      const options: Record<string, unknown> = { now: FIXED };
      if (rand() < 0.3) options.reason = pick(rand, ["policy sync", "sync \u{1F600}"]);
      if (rand() < 0.2) options.recordId = pick(rand, [records[0]!.id, "mem_chosen"]);
      if (rand() < 0.3) options.reviewerId = "op";
      await digest.addOutcome(() => {
        const { record, plan } = createMemoryConsolidationPlanForRecordWrite(bundle, input as never, options as never);
        return [record.id, shape(record), plan.id, plan.fingerprint, memoryConsolidationPlanToJson(plan)];
      });
    }
    return digest.hex();
  },
  async duplicates() {
    const rand = mulberry32(0xb2_36);
    const digest = new Digest();
    fakeDate();
    for (let index = 0; index < 120; index += 1) {
      const records = Array.from({ length: 2 + Math.floor(rand() * 5) }, (_, offset) => storable(rand, index * 8 + offset));
      await digest.addOutcome(async () => memoryConsolidationPlanToJson(await createMemoryConsolidationPlanFromBundle(bundleOf(records), { now: FIXED, reviewerId: "op" })));
    }
    return digest.hex();
  },
  async applyChecks() {
    const rand = mulberry32(0xb2_37);
    const digest = new Digest();
    fakeDate();
    for (let index = 0; index < 50; index += 1) {
      const records = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, offset) => storable(rand, index * 4 + offset));
      const store = new InMemoryMemoryStore();
      await store.restoreSnapshot(bundleOf(records));
      const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
      const target = pick(rand, records);
      const input: Record<string, unknown> = { scope: target.scope, content: "overwritten", tags: [], importance: 0.5 };
      for (const [field, names] of Object.entries(IDS)) maybeName(rand, input, field, names);
      if (target.scope !== "global") input[BINDING[target.scope as keyof typeof BINDING]] = pick(rand, IDS[BINDING[target.scope as keyof typeof BINDING]]!);
      if (rand() < 0.5) for (const field of Object.keys(IDS)) if (Object.hasOwn(target, field)) input[field] = (target as unknown as Record<string, unknown>)[field];
      await digest.addOutcome(async () => {
        const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, input as never, { now: FIXED, reviewerId: "op", ...(rand() < 0.8 ? { recordId: target.id } : {}) });
        const receipt = createMemoryConsolidationReceipt(plan, { now: FIXED, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["review:fuzz"], evalEvidenceRefs: ["eval:fuzz"], requireEvalEvidence: true });
        const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: FIXED, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:fuzz"], rehearsedActionIds: receipt.actions.map((action) => action.id) });
        const result = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: FIXED, actorId: "op", reviewerId: "op" });
        // The live bundle's id covers its operation log, whose ids are minted at random, and so do the receipt, the
        // rehearsal and a minted record id (it hashes the bundle id; the recordWrite family pins those ids).
        const outcome = JSON.stringify([result.status, result.applied, result.checks.map((check) => [check.name, check.status, check.evidenceRefs]),
          (await store.list()).map((record) => shape(record, ["createdAt", "updatedAt", "metadata"]))]);
        return JSON.parse(outcome.replace(/\b(memb|memconrec|memconrehearsal|mem_durable)_[0-9a-f]+/gu, "$1_<minted>")) as unknown[];
      });
    }
    return digest.hex();
  }
};

describe("P-POLL B2.3: a clean Object.prototype gives the same ids, hashes, records, requests and errors as 89c484238 (seeded fuzz)", () => {
  for (const [name, run] of Object.entries(families)) {
    it(`${name}: seeded cases hash to the digest recorded at 89c484238`, async () => {
      assertObjectPrototypeClean();
      const digest = await run();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      expect(digest).toBe(EXPECTED[name]);
      assertObjectPrototypeClean();
    });
  }
});
