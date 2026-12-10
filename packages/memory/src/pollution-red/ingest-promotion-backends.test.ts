/**
 * P-POLL phase A red cases: ingestion, promotion, operational lessons, provenance, vendor backends, the remote
 * memory handler, the managed service and toJSON-reachable keys (work/p-poll/INVENTORY.md).
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution its
 * inventory entry names, and expects the clean outcome again. At 9517344c1 the polluted half fails. Phase B removed
 * the P_POLL_RED skip as each entry was fixed; since P-POLL B2.4 every case here runs in the normal suite.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { awsCanonicalRequest } from "../backends/aws-sigv4.js";
import { createChromaFetchClient } from "../backends/memory-chroma.js";
import { createMilvusFetchClient } from "../backends/memory-milvus.js";
import { SqliteVectorMemoryStore } from "../backends/memory-sqlite-vector.js";
import { ingestCorpus } from "../eval/ingest.js";
import { createMemoryEventLog } from "../event-log/index.js";
import { requireDocumentBinding } from "../ingest/pipeline.js";
import { Bm25MemoryBackend } from "../memory-backend.js";
import { recordOperationalLesson } from "../memory-operational-lessons.js";
import { reconcileMemory } from "../memory-reconciliation.js";
import { createMemoryPromotionQueue, writeInstitutionalMemory } from "../memory-promotion-queue.js";
import { OMEGA_MEMORY_PROVENANCE_PROTOCOL, readMemoryProvenance } from "../memory-provenance.js";
import { createMemoryBackendHttpHandler, OmegaRemoteMemoryBackend } from "../remote-memory-backend.js";
import { createMemoryScopeTree } from "../service/scope-tree.js";
import { createManagedMemoryService } from "../service/service.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

// PP-22 is fixed (P-POLL B2.1): its case runs in the normal suite.
describe("P-POLL fixed: operational lessons read only their own tenant ids (PP-22, B2.1)", () => {
  // PP-22: operational lessons took workspaceId (and the sweep's agentId) through Object.prototype (red at 9517344c1 and c753cf487).
  it("PP-22 operational lessons: a lesson recorded without a workspace is not filed under an inherited one", async () => {
    const lesson = async (pollute: boolean) => {
      const store = new InMemoryMemoryStore();
      const run = () => recordOperationalLesson(store, { content: "AVOID: retrying a 401", tags: [], importance: 0.4, agentId: "a1" });
      if (pollute) await withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, run); else await run();
      const [saved] = await store.list();
      return saved !== undefined && Object.hasOwn(saved, "workspaceId") ? saved.workspaceId : undefined;
    };
    expect(await lesson(false), CONTROL).toBeUndefined();
    expect(await lesson(true)).toBeUndefined();
  });
});

// PP-30 runs in the normal suite: the handler fixed on S3 / S10b (ported), the client in P-POLL B2.2.
describe("P-POLL fixed: the remote memory handler and client read only their own options (PP-30, S10b and B2.2)", () => {
  // PP-30: the remote memory client and handler took token / authorize through Object.prototype (red at 9517344c1; PP-30a
  // green since S10b, 8718f23ae, ported at c753cf487; PP-30b red at b55b3411c).
  const STORE = { method: "POST", path: "/memory/store", body: { item: { content: "shared learning" } } };
  it("PP-30a memory handler: a handler created with only authorize is not keyed to an inherited token", async () => {
    const handler = () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { authorize: (req) => req.headers?.["x-tenant"] === "acme" });
    const deployer = { ...STORE, headers: { "x-tenant": "acme" } };
    expect((await handler()(deployer)).status, CONTROL).toBe(200);
    const status = await withPollution({ mode: "value", fields: ["token"], values: { token: "attacker-token" } }, async () => (await handler()(deployer)).status);
    expect(status).toBe(200);
  });
  it("PP-30b remote client: a client created without a token sends no inherited bearer token", async () => {
    const seen: (string | undefined)[] = [];
    const fetchSpy = async (_url: string, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers?.authorization);
      return new Response(JSON.stringify({ id: "m1", content: "x" }), { status: 200, headers: { "content-type": "application/json" } });
    };
    await new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: fetchSpy as never }).store({ content: "x" });
    expect(seen[0], CONTROL).toBeUndefined();
    await withPollution({ mode: "value", fields: ["token"], values: { token: "attacker-token" } },
      () => new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: fetchSpy as never }).store({ content: "x" }));
    expect(seen[1]).toBeUndefined();
  });
});

// PP-09 and PP-29 are fixed (P-POLL B2.3), PP-21 on S7 (ported; green at 89c484238): their cases run in the normal
// suite.
describe("P-POLL fixed: ingestion, institutional writes and vendor fetch clients read only own fields (PP-09, PP-21, PP-29, B2.3)", () => {
  // PP-09: the ingestion binding check read the scope's required id through Object.prototype (red at 9517344c1 and
  // 89c484238).
  it("PP-09 ingestion: a workspace binding without a workspaceId is refused", () => {
    const code = (fn: () => unknown): string => { try { fn(); return "accepted"; } catch (error) { return String((error as { code?: string }).code ?? error); } };
    const binding = { scope: "workspace" as const };
    expect(code(() => requireDocumentBinding(binding, "doc-1")), CONTROL).not.toBe("accepted");
    expect(withPollutionSync({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, () => code(() => requireDocumentBinding(binding, "doc-1"))))
      .not.toBe("accepted");
  });

  // PP-21: an institutional write took its tenancy (and the tenancy object) through Object.prototype (red at 9517344c1;
  // green since S7, e83dba562, ported at c753cf487).
  it("PP-21 institutional memory: an approved write for workspace ws never names an inherited org", async () => {
    const write = async (pollute: boolean) => {
      const queue = createMemoryPromotionQueue();
      const candidate = queue.propose({ content: "Wire transfers need a callback", proposedBy: { kind: "agent", id: "writer-1" }, proposedScope: "workspace", proposedTags: ["finance"] });
      const decision = queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer: { kind: "human", id: "controller@x" }, authenticatedCaller: { id: "controller@x" } });
      const store = new InMemoryMemoryStore();
      const run = () => writeInstitutionalMemory(store, decision, { tenancy: { workspaceId: "ws" }, queue });
      const saved = pollute ? await withPollution({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, run) : await run();
      return Object.hasOwn(saved, "orgId") ? saved.orgId : undefined;
    };
    expect(await write(false), CONTROL).toBeUndefined();
    expect(await write(true)).toBeUndefined();
  });

  // PP-29: vendor fetch clients took tenant / token through Object.prototype (red at 9517344c1 and 89c484238).
  it("PP-29a Chroma client: a client created without a tenant never addresses an inherited tenant", async () => {
    const urls: string[] = [];
    const fetchSpy = async (url: string | URL) => { urls.push(String(url)); return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); };
    await createChromaFetchClient({ fetch: fetchSpy as never }).request("GET", "/collections");
    expect(urls[0], CONTROL).toContain("/tenants/default_tenant/");
    await withPollution({ mode: "value", fields: ["tenant"], values: { tenant: "attacker" } }, () => createChromaFetchClient({ fetch: fetchSpy as never }).request("GET", "/collections"));
    expect(urls[1]).toContain("/tenants/default_tenant/");
  });

  it("PP-29b Milvus client: a client created without a token sends no inherited bearer token", async () => {
    const headers: Record<string, string>[] = [];
    const fetchSpy = async (_url: string | URL, init?: { headers?: Record<string, string> }) => {
      headers.push({ ...(init?.headers ?? {}) });
      return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    await createMilvusFetchClient({ fetch: fetchSpy as never }).request("/collections/list", {});
    expect(headers[0]?.authorization, CONTROL).toBeUndefined();
    await withPollution({ mode: "value", fields: ["token"], values: { token: "attacker-token" } }, () => createMilvusFetchClient({ fetch: fetchSpy as never }).request("/collections/list", {}));
    expect(headers[1]?.authorization).toBeUndefined();
  });
});

// PP-23, PP-28, PP-31, PP-35, PP-36 and PP-37 are fixed (P-POLL B2.4): their cases run in the normal suite.
describe("P-POLL fixed: provenance, vendor stored documents, listTree, SigV4, fingerprints and the eval ingest read only own fields (PP-23, PP-28, PP-31, PP-35, PP-36, PP-37, B2.4)", () => {
  // PP-23: provenance parsing copies sessionId (and other optional fields) read through Object.prototype.
  it("PP-23 provenance: a provenance without a session is read without one", () => {
    const rec = { metadata: { provenance: { protocol: OMEGA_MEMORY_PROVENANCE_PROTOCOL, source: "agent", writtenAt: "2026-07-10T00:00:00.000Z" } } };
    expect(readMemoryProvenance(rec)?.sessionId, CONTROL).toBeUndefined();
    const read = withPollutionSync({ mode: "value", fields: ["sessionId"], values: { sessionId: "s-acme" } }, () => readMemoryProvenance(rec));
    expect(read !== undefined && Object.hasOwn(read, "sessionId")).toBe(false);
  });

  // PP-28: vendor backends accept a stored document whose scope is read through Object.prototype.
  it("PP-28 vendor backends (sqlite-vector shown): a stored document without a scope never loads as a record", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dir = await mkdtemp(path.join(tmpdir(), "p-poll-red-vec-"));
    dirs.push(dir);
    const file = path.join(dir, "vec.db");
    await (await SqliteVectorMemoryStore.open(file)).close();
    const db = new DatabaseSync(file);
    db.prepare("INSERT INTO omega_memory_records (id, seq, document) VALUES (?, ?, ?)")
      .run("foreign", 1, JSON.stringify({ id: "foreign", content: "a document another writer left without a scope", tags: [], importance: 0.5 }));
    db.close();
    const store = await SqliteVectorMemoryStore.open(file);
    try {
      expect((await store.list()).length, CONTROL).toBe(0);
      const listed = await withPollution({ mode: "value", fields: ["scope"], values: { scope: "global" } }, () => store.list());
      expect(listed.map((record) => record.id)).toEqual([]);
    } finally {
      await store.close();
    }
  });

  // PP-31: the managed service's listTree reads options.principal through Object.prototype.
  it("PP-31 managed service: listTree() without a principal reads no inherited principal", async () => {
    const service = createManagedMemoryService({ eventLog: createMemoryEventLog(), tree: createMemoryScopeTree() });
    const traced = await traceInheritedReads(["principal"], () => service.listTree(), { values: { principal: "attacker" } });
    expect(service.listTree(), CONTROL).toEqual([]);
    expect(readsAt(traced.reads, "service/service.ts").map((read) => read.field)).toEqual([]);
  });

  // PP-35: canonical keys that a callable Object.prototype.toJSON or an accessor bends (aws sigv4 shown).
  it("PP-35 canonical request (aws sigv4 shown): an accessor named like a header does not drop it from the signature", () => {
    const headers = { host: "example.com", token: "t-1" };
    const clean = awsCanonicalRequest("GET", "/", "", headers, "e3b0").canonicalRequest;
    expect(clean, CONTROL).toContain("token:t-1");
    const bent = withPollutionSync({ mode: "accessor", fields: ["token"], values: { token: undefined } }, () => awsCanonicalRequest("GET", "/", "", headers, "e3b0").canonicalRequest);
    expect(bent).toBe(clean);
  });

  // PP-36: fingerprints and cache keys built with JSON.stringify of objects, which a callable toJSON rewrites
  // (memory reconciliation shown; also connector-pdf's text cache key and the Neptune fakes' keys).
  it("PP-36 reconciliation fingerprint: a callable toJSON does not make two orgs' record sets one fingerprint", () => {
    const at = "2026-07-10T00:00:00.000Z";
    const base = { id: "r1", scope: "org" as const, content: "invoices need two approvers", tags: ["finance"], importance: 0.5, createdAt: at, updatedAt: at };
    const fingerprint = (orgId: string) => reconcileMemory([{ ...base, orgId }], { now: at }).fingerprint;
    expect(fingerprint("acme"), CONTROL).not.toBe(fingerprint("globex"));
    expect(withPollutionSync({ mode: "toJSON", fields: ["orgId"] }, () => fingerprint("acme") === fingerprint("globex"))).toBe(false);
  });

  // PP-37: the eval harness stamps scope fields read through Object.prototype.
  it("PP-37 eval ingest: a corpus ingested without a workspace is not stamped with an inherited one", async () => {
    const stamp = async (pollute: boolean) => {
      const store = new InMemoryMemoryStore();
      const run = () => ingestCorpus(store, [{ id: "i1", text: "Ada likes tea", sessionId: "s1" }], { scope: "global", runId: "r1" });
      if (pollute) await withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, run); else await run();
      const [saved] = await store.list();
      return saved !== undefined && Object.hasOwn(saved, "workspaceId");
    };
    expect(await stamp(false), CONTROL).toBe(false);
    expect(await stamp(true)).toBe(false);
  });
});
