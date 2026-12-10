/**
 * P-POLL B2.4: the MEDIUM and LOW entries in @omega/memory (PP-02, PP-07, PP-13, PP-17, PP-20, PP-28; PP-03, PP-08,
 * PP-16, PP-19, PP-23, PP-35, PP-36, PP-51, PP-52, PP-59, and the toJSON halves of PP-02 and PP-05). The event hash,
 * the event stores' tenancy columns, the record guard, export and projection filters, supersession, the vendor stores'
 * stored-document check, the operation log, provenance, AWS SigV4 headers, keys and fingerprints, the ground-truth gate,
 * the ACL's `inherited` flag and status filters read a field through the prototype chain, or write one into a plain
 * object, or JSON.stringify an object whose prototype a callable `toJSON` reaches. With a field set on Object.prototype,
 * and none of that name on the caller's object, an append threw or left a chain that no longer verifies, an unbound
 * event was filed under another organization, a record without its binding id was stored, an export dropped another
 * owner's records (and restoring it deleted them), one tenancy's record hid another's, a scope-less document loaded
 * for every tenant, a failed check promoted, and a grant made without `inherited` covered every descendant.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 92d890d09 (P-POLL B2.3) every polluted half fails and every control passes. These
 * cases are not skipped. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2: a fix must not rely on
 * the freeze).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { awsCanonicalRequest, signAwsRequestV4 } from "../backends/aws-sigv4.js";
import { fakeNeptuneRecordKey } from "../backends/memory-neptune-fake.js";
import { SqliteVectorMemoryStore } from "../backends/memory-sqlite-vector.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  type OmegaMemoryScopeRef
} from "../contracts.js";
import { createMemoryEventLog, createMemoryPostgresEventStore, createMemorySqliteEventStore, hashCanonical } from "../event-log/index.js";
import { normalizeProducer } from "../event-log/validation.js";
import { memoryQuarantineVerdict } from "../memory-quarantine.js";
import { reconcileMemory } from "../memory-reconciliation.js";
import { memoryRecordExplicitlyHumanAuthored } from "../memory-record-authorship.js";
import { MEMORY_SUPERSEDES_METADATA_KEY, supersededMemoryIds } from "../memory-supersession.js";
import { OMEGA_MEMORY_PROVENANCE_PROTOCOL, readMemoryProvenance, stampMemoryProvenance } from "../memory-provenance.js";
import { canonicalSha256 } from "../mgmt/types.js";
import { createOmegaEvidenceProofReceipt } from "../proof-receipts.js";
import { createMemoryAcl } from "../service/acl.js";
import { createMemoryScopeTree } from "../service/scope-tree.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  evaluateSharedMemoryLease,
  filterMemoryConsolidationReceipts,
  filterMemoryConsolidationRollbackApplyResults
} from "../stores/memory.js";
import { InMemoryTemporalDecisionStore } from "../temporal/decision-store.js";
import type { MemoryRecord } from "../types.js";
import { withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const AT = "2026-10-23T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-4-"));
  dirs.push(dir);
  return dir;
}

/** The three ways a field reaches Object.prototype: a data property, one a JSON `__proto__` merge writes, an accessor. */
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const KINDS = [
  { scope: "user", field: "ownerId", id: "ada" },
  { scope: "org", field: "orgId", id: "acme" },
  { scope: "workspace", field: "workspaceId", id: "w-acme" },
  { scope: "agent", field: "agentId", id: "agent-a" },
  { scope: "session", field: "sessionId", id: "s-acme" }
] as const;
const record = (fields: Partial<MemoryRecord> & Pick<MemoryRecord, "id" | "scope" | "content">): MemoryRecord =>
  ({ tags: [], importance: 0.5, createdAt: AT, updatedAt: AT, ...fields }) as MemoryRecord;
const producer = { id: "worker", source: "learning" as const };
const unbound = (): OmegaMemoryScopeRef => createMemoryScopeRef({ id: "scope-u", scope: "agent", agentId: "a9" });
/** A callable Object.prototype.toJSON that rewrites every array it is asked about (the harness's toJSON mode strips
 * fields from plain objects only); removed again before it returns. */
function withArrayRewritingToJSON<T>(run: () => T): T {
  Object.defineProperty(Object.prototype, "toJSON", {
    configurable: true, enumerable: false, writable: true,
    value: function rewriteArrays(this: unknown) { return Array.isArray(this) ? ["rewritten"] : this; }
  });
  try {
    return run();
  } finally {
    delete (Object.prototype as Record<string, unknown>).toJSON;
  }
}

describe("P-POLL B2.4 PP-02 (and PP-05's toJSON half): the event hash canonicalizes into objects with no prototype", () => {
  for (const mode of ["accessor", "getter"] as const) {
    for (const field of ["orgId", "agentId", "text"]) {
      it(`PP-02 ${mode} ${field}: an append does not throw, and the chain still verifies once the pollution is gone`, () => {
        const scope = createMemoryScopeRef({ id: "scope-a1", scope: "agent", orgId: "acme", agentId: "a1" });
        const append = (log: ReturnType<typeof createMemoryEventLog>) => log.append({ id: "ev-1", kind: "observe", scope, producer: { ...producer, agentId: "a1" }, content: { text: "note" }, recordedAt: AT });
        const clean = createMemoryEventLog({ now: () => AT });
        const cleanEvent = append(clean);
        expect(clean.verifyChain().ok, CONTROL).toBe(true);
        const log = createMemoryEventLog({ now: () => AT });
        const event = withPollutionSync({ mode, fields: [field] }, () => append(log));
        expect({ ok: log.verifyChain().ok, hash: event.eventHash }).toEqual({ ok: true, hash: cleanEvent.eventHash });
      });
    }
  }
  it("PP-02 toJSON: a callable Object.prototype.toJSON changes no event hash, nested arrays included", () => {
    const value = { id: "e1", scope: { id: "s", orgId: "acme" }, tags: [["a", { b: 1 }], []], content: { list: [1, "x", null] } };
    const clean = hashCanonical(value);
    expect(hashCanonical({ ...value, tags: [] }), CONTROL).not.toBe(clean);
    expect([withPollutionSync({ mode: "toJSON", fields: ["orgId"] }, () => hashCanonical(value)), withArrayRewritingToJSON(() => hashCanonical(value))]).toEqual([clean, clean]);
  });
  it("PP-05 toJSON half: a callable Object.prototype.toJSON changes no canonicalSha256, arrays included", () => {
    const value = { records: [{ id: "r1", orgId: "acme", tags: ["t"] }, { id: "r2", tags: [] }], at: AT };
    const clean = canonicalSha256(value);
    expect(canonicalSha256({ ...value, records: [] }), CONTROL).not.toBe(clean);
    expect([withPollutionSync({ mode: "toJSON", fields: ["orgId"] }, () => canonicalSha256(value)), withArrayRewritingToJSON(() => canonicalSha256(value))]).toEqual([clean, clean]);
  });
  it("PP-02 still-works check: an own __proto__ key (JSON.parse) hashes as it did; it never landed in the canonical object", () => {
    const parsed = JSON.parse('{"__proto__":{"orgId":"acme"},"id":"e1"}') as Record<string, unknown>;
    expect(hashCanonical(parsed), CONTROL).toBe(hashCanonical({ id: "e1" }));
  });
});

describe("P-POLL B2.4 PP-07, PP-03, PP-08: the event stores write and revive only an event's own tenancy", () => {
  const FIELDS = ["tenantId", "orgId", "workspaceId", "userId", "processId", "societyId", "sessionId", "lineageId"] as const;
  const columns = ["tenant_id", "org_id", "workspace_id", "user_id", "process_id", "society_id", "session_id", "lineage_id"] as const;
  for (const mode of MODES) {
    it(`PP-07 SQLite (${mode.name}): an event of an unbound scope is filed under none of the eight inherited ids`, async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const dir = await scratch();
      const row = (file: string): Record<string, unknown> => {
        const db = new DatabaseSync(file);
        try { return db.prepare(`SELECT ${columns.join(", ")}, producer_agent_id, producer_process_id FROM omega_memory_events`).get() as Record<string, unknown>; } finally { db.close(); }
      };
      const write = (file: string) => createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath: file }), now: () => AT })
        .append({ id: "ev-1", kind: "observe", scope: unbound(), producer, content: { text: "note" }, recordedAt: AT });
      write(path.join(dir, "clean.db"));
      const clean = row(path.join(dir, "clean.db"));
      expect(Object.values(clean).every((value) => value === null), CONTROL).toBe(true);
      const values = Object.fromEntries([...FIELDS, "processId"].map((field) => [field, `${field}-acme`]));
      withPollutionSync(mode.options({ ...values, agentId: "agent-acme" }), () => write(path.join(dir, "polluted.db")));
      expect(row(path.join(dir, "polluted.db"))).toEqual(clean);
    });
    it(`PP-07 Postgres (${mode.name}): an event of an unbound scope is inserted with no inherited id`, () => {
      const inserted = (pollute: boolean): unknown[] => {
        const params: unknown[] = [];
        const client = { query: (sql: string, values?: readonly unknown[]) => { if (/^\s*INSERT/iu.test(sql)) params.push(...(values ?? [])); return []; } };
        const run = () => createMemoryEventLog({ eventStore: createMemoryPostgresEventStore({ client }), now: () => AT })
          .append({ id: "ev-1", kind: "observe", scope: unbound(), producer, content: { text: "note" }, recordedAt: AT });
        if (pollute) withPollutionSync(mode.options({ orgId: "acme", workspaceId: "w-acme", processId: "p-acme" }), run); else run();
        return params;
      };
      expect(inserted(false), CONTROL).not.toContain("acme");
      expect(inserted(true)).toEqual(inserted(false));
    });
    it(`PP-03 producer (${mode.name}): a producer without a name, agent, process or metadata is stamped with none`, () => {
      const clean = normalizeProducer(producer);
      expect(Object.keys(clean), CONTROL).toEqual(["id", "source"]);
      const stamped = withPollutionSync(mode.options({ agentId: "attacker", processId: "p-attacker", name: "Mallory", metadata: { forged: true } }), () => normalizeProducer(producer));
      expect(Object.keys(stamped)).toEqual(["id", "source"]);
    });
  }
  it("PP-08 revive (JSON merge): a persisted event with no scope is quarantined, not revived into an inherited scope", async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const file = path.join(await scratch(), "log.jsonl");
    createMemoryEventLog({ filePath: file, now: () => AT }).append({ id: "ev-1", kind: "observe", scope: unbound(), producer, content: { text: "note" }, recordedAt: AT });
    const event = JSON.parse((await readFile(file, "utf8")).split("\n")[0]!) as Record<string, unknown>;
    delete event.scope;
    await writeFile(file, `${JSON.stringify(event)}\n`);
    expect(createMemoryEventLog({ filePath: file, now: () => AT }).list(), CONTROL).toHaveLength(0);
    const acme = createMemoryScopeRef({ id: "acme-w", scope: "workspace", orgId: "acme", workspaceId: "w-acme" });
    expect(withPollutionSync(MODES[1]!.options({ scope: acme }), () => createMemoryEventLog({ filePath: file, now: () => AT }).list().length)).toBe(0);
  });
});

describe("P-POLL B2.4 PP-13: the write-time binding guard reads the record's own scope and binding id", () => {
  for (const kind of KINDS) {
    for (const mode of MODES) {
      it(`PP-13 ${kind.scope} (${mode.name}): a ${kind.scope}-scoped record without its ${kind.field} is refused`, async () => {
        const store = new InMemoryMemoryStore();
        const input = { scope: kind.scope, content: `no ${kind.field}`, tags: [], importance: 0.5 };
        await expect(store.put(input), CONTROL).rejects.toThrow(new RegExp(kind.field, "u"));
        await expect(withPollution(mode.options({ [kind.field]: kind.id }), () => store.put(input))).rejects.toThrow(new RegExp(kind.field, "u"));
        expect(await store.list()).toEqual([]);
      });
    }
  }
});

describe("P-POLL B2.4 PP-17 (HIGH under ruling 51(4)): an export never drops another owner's records, so restoring it deletes none", () => {
  for (const [field, own, other] of [["ownerId", "ana", "bob"], ["workspaceId", "w-acme", "w-beta"], ["agentId", "agent-a", "agent-b"]] as const) {
    for (const mode of MODES) {
      it(`PP-17 ${field} (${mode.name}): an export without filters keeps ${other}'s records, and its restore keeps them`, async () => {
        const store = new InMemoryMemoryStore();
        await store.put({ scope: "global", [field]: own, content: `${own}'s note`, tags: [], importance: 0.5 } as never);
        await store.put({ scope: "global", [field]: other, content: `${other}'s note`, tags: [], importance: 0.5 } as never);
        expect((await store.exportSnapshot({ label: "all" })).records.length, CONTROL).toBe(2);
        const bundle = await withPollution(mode.options({ [field]: own }), () => store.exportSnapshot({ label: "all" }));
        await store.restoreSnapshot(bundle);
        expect((await store.list()).map((saved) => saved.content).sort()).toEqual([`${other}'s note`, `${own}'s note`].sort());
      });
    }
  }
  it("PP-17 scope (JSON merge): a snapshot, a projection and a block listing without a scope keep every scope", async () => {
    const dir = await scratch();
    for (const store of [new InMemoryMemoryStore(), new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null })]) {
      await store.put({ scope: "agent", agentId: "a1", content: "agent note", tags: [], importance: 0.5 });
      await store.put({ scope: "workspace", workspaceId: "w1", content: "workspace note", tags: [], importance: 0.5 });
      await store.createBlock({ label: "persona", content: "be brief", scope: "global" });
      await store.createBlock({ label: "team", content: "ship weekly", scope: "workspace", workspaceId: "w1", namespace: "ns1" });
      const counts = async () => [(await store.snapshot({})).records.length, (await store.project({})).nodes.length, (await store.listBlocks({})).length];
      const clean = await counts();
      expect(clean[0], CONTROL).toBe(2);
      expect(await withPollution(MODES[1]!.options({ scope: "agent", namespace: "ns2" }), counts)).toEqual(clean);
    }
  });
});

describe("P-POLL B2.4 PP-20 (HIGH under ruling 51(4)): one tenancy's record never supersedes another's", () => {
  for (const field of ["orgId", "ownerId", "workspaceId", "agentId"] as const) {
    for (const mode of MODES) {
      it(`PP-20 ${field} (${mode.name}): a record naming ${field} never hides one that names none`, () => {
        const old = record({ id: "old", scope: "global", content: "old fact", createdAt: "2026-01-01T00:00:00.000Z" });
        const replacing = record({ id: "new", scope: "global", [field]: "acme", content: "new fact", metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: ["old"] } } as never);
        expect([...supersededMemoryIds([old, replacing])], CONTROL).toEqual([]);
        expect([...withPollutionSync(mode.options({ [field]: "acme" }), () => supersededMemoryIds([old, replacing]))]).toEqual([]);
      });
    }
  }
});

describe("P-POLL B2.4 PP-28 (HIGH under ruling 51(4)): a vendor store loads a stored document only when it holds its own scope", () => {
  for (const mode of MODES) {
    it(`PP-28 sqlite-vector (${mode.name}): a document another writer left without a scope never loads, for any caller`, async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const file = path.join(await scratch(), "vec.db");
      await (await SqliteVectorMemoryStore.open(file)).close();
      const db = new DatabaseSync(file);
      db.prepare("INSERT INTO omega_memory_records (id, seq, document) VALUES (?, ?, ?)")
        .run("foreign", 1, JSON.stringify({ id: "foreign", orgId: "globex", content: "globex's vault code is 4471", tags: [], importance: 0.5, createdAt: AT, updatedAt: AT }));
      db.close();
      const store = await SqliteVectorMemoryStore.open(file);
      try {
        const seen = async () => [(await store.list()).map((saved) => saved.id), (await store.search({ text: "vault code", scopes: ["global"], orgId: "acme" } as never)).length];
        expect(await seen(), CONTROL).toEqual([[], 0]);
        expect(await withPollution(mode.options({ scope: "global" }), seen)).toEqual([[], 0]);
      } finally {
        await store.close();
      }
    });
  }
});

describe("P-POLL B2.4 PP-16, PP-19, PP-23: the operation log, lease review and provenance read and write only own fields", () => {
  for (const mode of MODES) {
    it(`PP-16 (${mode.name}): put, block and delete entries name neither an inherited actor nor an inherited tenancy`, async () => {
      const entries = async (pollute: boolean) => {
        const store = new InMemoryMemoryStore();
        const run = async () => {
          const saved = await store.put({ scope: "agent", agentId: "a1", content: "note", tags: [], importance: 0.5 }, {});
          await store.createBlock({ label: "persona", content: "be brief", scope: "global" });
          await store.delete(saved.id, {});
        };
        if (pollute) await withPollution(mode.options({ actor: { agentId: "attacker", userId: "mallory" }, ownerId: "ana", workspaceId: "w-acme", namespace: "ns-x" }), run);
        else await run();
        return (await store.listOperations()).map(({ id: _id, createdAt: _at, ...rest }) =>
          JSON.stringify(rest).replace(/mem(block)?_[0-9a-f-]+/gu, "<id>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu, "<at>"));
      };
      const clean = await entries(false);
      expect(clean.join(), CONTROL).not.toMatch(/attacker|mallory|ana|w-acme|ns-x/u);
      expect(await entries(true)).toEqual(clean);
    });
    it(`PP-19 (${mode.name}): a holder without an agentId is reviewed as having none`, () => {
      const rec = record({ id: "rec-a2", scope: "agent", agentId: "a2", content: "a2's private note" });
      const lease = { id: "lease-1", issuer: { id: "issuer" }, holder: { id: "holder-1" }, refs: [{ kind: "memory" as const, id: rec.id }], permissions: ["read" as const], createdAt: AT };
      const clean = JSON.stringify(evaluateSharedMemoryLease({ lease, records: [rec] } as never));
      expect(clean, CONTROL).toContain("rec-a2");
      expect(JSON.stringify(withPollutionSync(mode.options({ agentId: "a2", scope: "global" }), () => evaluateSharedMemoryLease({ lease, records: [rec] } as never)))).toBe(clean);
    });
    it(`PP-23 (${mode.name}): provenance read or stamped without a session names none; a record without provenance is not human-authored`, () => {
      const rec = { metadata: { provenance: { protocol: OMEGA_MEMORY_PROVENANCE_PROTOCOL, source: "agent", writtenAt: AT } } };
      const run = () => [readMemoryProvenance(rec), stampMemoryProvenance({ metadata: {} }, { now: () => AT, source: "runtime" }).metadata,
        memoryRecordExplicitlyHumanAuthored({ id: "m1", scope: "agent", agentId: "a1", content: "note", tags: [], metadata: {} } as never)];
      const clean = JSON.stringify(run());
      expect(clean, CONTROL).not.toContain("sessionId");
      expect(JSON.stringify(withPollutionSync(mode.options({ sessionId: "s-acme", writerAgentId: "attacker", provenance: { source: "user" } }), run))).toBe(clean);
    });
  }
  it("PP-23 getter: stamping a provenance does not throw under a getter-only Object.prototype.sessionId", () => {
    const stamp = () => stampMemoryProvenance({ metadata: {} }, { now: () => AT, source: "runtime", sessionId: "s1" }).metadata;
    const clean = stamp();
    expect(JSON.stringify(clean), CONTROL).toContain('"sessionId":"s1"');
    expect(withPollutionSync({ mode: "getter", fields: ["sessionId"] }, stamp)).toEqual(clean);
  });
});

describe("P-POLL B2.4 PP-35, PP-36: SigV4 headers, keys and fingerprints are not bent by an accessor or a callable toJSON", () => {
  for (const mode of ["accessor", "getter"] as const) {
    it(`PP-35 ${mode}: a header named like an inherited accessor is signed with its value, and the Host header is sent`, () => {
      const headers = { "content-type": "application/json", token: "t-1" };
      const sign = () => signAwsRequestV4({ method: "POST", url: "https://h.example.com:8182/q", headers, body: "{}", region: "us-east-1", service: "neptune-db",
        credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-secret" }, now: new Date(AT) } as never);
      const clean = sign();
      const canonical = () => awsCanonicalRequest("GET", "/", "", { host: "example.com", token: "t-1" }, "e3b0").canonicalRequest;
      expect(canonical(), CONTROL).toContain("token:t-1");
      expect(withPollutionSync({ mode, fields: ["token", "host"] }, () => [sign(), canonical()])).toEqual([clean, canonical()]);
    });
  }
  it("PP-36 toJSON: reconciliation fingerprints of two orgs' record sets stay distinct, and the fake's keys stay apart", () => {
    const base = { id: "r1", scope: "org" as const, content: "invoices need two approvers", tags: ["finance"], importance: 0.5, createdAt: AT, updatedAt: AT };
    const fingerprints = () => [reconcileMemory([{ ...base, orgId: "acme" }], { now: AT }).fingerprint, reconcileMemory([{ ...base, orgId: "globex" }], { now: AT }).fingerprint,
      fakeNeptuneRecordKey("acme", "r1"), fakeNeptuneRecordKey("globex", "r1")];
    const clean = fingerprints();
    expect(new Set(clean).size, CONTROL).toBe(4);
    expect([withPollutionSync({ mode: "toJSON", fields: ["orgId"] }, fingerprints), withArrayRewritingToJSON(fingerprints)]).toEqual([clean, clean]);
  });
});

describe("P-POLL B2.4 PP-51, PP-52, PP-59: the ground-truth gate, the ACL flag and status filters read only own fields", () => {
  const contract = () => createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"], requiredEvidenceRefs: ["exec-log"] });
  for (const mode of MODES) {
    it(`PP-51 (${mode.name}): a failed check never promotes; a tier-less verifier is refused; a failed proof is failed`, () => {
      const run = (): string[] => {
        const failed = createGroundTruthReceipt({ subject: { kind: "memory", id: "m1" }, contract: contract(), verifier: { id: "exec", kind: "execution", trustTier: "strong", independent: true },
          checks: [{ id: "c", status: "failed", assertions: ["re-derived"], evidenceRefs: ["exec-log"] }] });
        let decision: string;
        try {
          decision = createPromotionDecision({ decision: "promote", subject: { kind: "memory", id: "m1" }, reason: "verified", groundTruthReceipts: [failed] }).decision;
        } catch {
          decision = `refused (${failed.status})`;
        }
        let tierless: string;
        try {
          createGroundTruthReceipt({ subject: { kind: "memory", id: "m1" }, contract: contract(), verifier: { id: "self", kind: "execution" } as never,
            checks: [{ id: "c", status: "passed", assertions: ["claimed"], evidenceRefs: ["exec-log"] }] });
          tierless = "accepted";
        } catch {
          tierless = "refused";
        }
        const proof = createOmegaEvidenceProofReceipt({ surface: "console", subject: { kind: "page", id: "p1" }, checks: [{ id: "c", status: "failed", assertions: ["renders"] }] as never }).status;
        return [decision, tierless, proof];
      };
      expect(run(), CONTROL).toEqual(["refused (failed)", "refused", "failed"]);
      expect(withPollutionSync(mode.options({ status: "passed", trustTier: "strong", independent: true }), run)).toEqual(["refused (failed)", "refused", "failed"]);
    });
    it(`PP-52 (${mode.name}): a grant made without \`inherited\` covers no descendant`, () => {
      const run = () => {
        const tree = createMemoryScopeTree();
        for (const node of ["org:acme", "org:acme/team:finance", "org:acme/team:finance/agent:payroll"]) tree.addNode({ path: node });
        const acl = createMemoryAcl();
        const grant = acl.grant({ node: "org:acme/team:finance", principalId: "intern", rights: ["read"], grantedBy: "admin", grantedAt: AT });
        return { inherited: grant.inherited, payrollRead: (acl.evaluate(tree, "intern", "org:acme/team:finance/agent:payroll", "read") as { allowed?: boolean }).allowed === true };
      };
      expect(run(), CONTROL).toEqual({ inherited: false, payrollRead: false });
      expect(withPollutionSync(mode.options({ inherited: true }), run)).toEqual({ inherited: false, payrollRead: false });
    });
    it(`PP-59 (${mode.name}): filters that name no status keep everything; a verdict without a status carries none`, async () => {
      const receipts = [{ id: "r1", status: "applied", generatedAt: AT }, { id: "r2", status: "blocked", generatedAt: AT }] as never[];
      const decisions = new InMemoryTemporalDecisionStore();
      const run = async () => [filterMemoryConsolidationReceipts(receipts, {}).length, filterMemoryConsolidationRollbackApplyResults(receipts, {}).length,
        (await decisions.list({})).length, Object.keys(memoryQuarantineVerdict({ reason: "review" }))];
      const clean = await run();
      expect(clean.slice(0, 2), CONTROL).toEqual([2, 2]);
      expect(await withPollution(mode.options({ status: "applied" }), run)).toEqual(clean);
    });
  }
});
