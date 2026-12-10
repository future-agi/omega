/**
 * P-POLL phase A red cases: the event log, scope refs and lifecycle jobs (work/p-poll/INVENTORY.md).
 *
 * Each case first runs its scenario on a clean Object.prototype (the control, which passes), then under the
 * pollution named in the inventory entry, and asserts the clean outcome again. At 9517344c1 the second half fails:
 * that is the defect. Skipped unless P_POLL_RED is set, so the normal suite stays green until phase B fixes the
 * entries; phase B turns each case on (removes the skip) as it lands the fix.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  type OmegaMemoryScopeRef
} from "../contracts.js";
import {
  createMemoryEventLog,
  createMemoryPostgresEventStore,
  createMemorySqliteEventStore,
  hashCanonical,
  scopeContains,
  type MemoryEventLog
} from "../event-log/index.js";
import { normalizeProducer } from "../event-log/validation.js";
import { createMemoryGraphIndex, MEMORY_GRAPH_UNGATED } from "../graph/index.js";
import { applyRetentionPolicy, compactLowValueMemories, runConsolidationCycle } from "../mgmt/index.js";
import { canonicalSha256, memoryScopeAuthorityKey, sameMemoryScopeAuthority } from "../mgmt/types.js";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync } from "../../../../scripts/lib/pollution-harness.mjs";

const RED = (process.env.P_POLL_RED ?? "") !== "";
const NOW = "2026-07-10T00:00:00.000Z";
const day = 86_400_000;
const producer = { id: "worker", source: "learning" as const, agentId: "a1" };
const newLog = (): MemoryEventLog => createMemoryEventLog({ now: () => NOW });
const acmeAgent = (): OmegaMemoryScopeRef => createMemoryScopeRef({ id: "scope-a1", scope: "agent", orgId: "acme", agentId: "a1" });
const acmeSession = (): OmegaMemoryScopeRef =>
  createMemoryScopeRef({ id: "scope-s1", scope: "session", orgId: "acme", agentId: "a1", sessionId: "s1" });
const unbound = (): OmegaMemoryScopeRef => createMemoryScopeRef({ id: "scope-u", scope: "agent", agentId: "a9" });
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-red-"));
  dirs.push(dir);
  return dir;
};

function observe(log: MemoryEventLog, scope: OmegaMemoryScopeRef, text: string, ageDays: number): string {
  return log.append({ kind: "observe", scope, producer, content: { text }, recordedAt: new Date(Date.parse(NOW) - ageDays * day).toISOString() }).id;
}
function promote(log: MemoryEventLog, scope: OmegaMemoryScopeRef, id: string): void {
  const contract = createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"], requiredEvidenceRefs: ["exec-log"] });
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id }, contract,
    verifier: { id: "exec", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "c", status: "passed", assertions: ["re-derived"], evidenceRefs: ["exec-log"] }]
  });
  log.append({
    kind: "promote", scope, producer, targetEventId: id,
    promotionDecision: createPromotionDecision({ decision: "promote", subject: { kind: "memory", id }, reason: "verified", groundTruthReceipts: [receipt] })
  });
}

// PP-01 is fixed (P-POLL B2.1): its cases run in the normal suite.
describe("P-POLL fixed: retention reads only the policy's own rules, limits and flags (PP-01, B2.1)", () => {
  // PP-01: retention read its rule map, limits and flags through Object.prototype (red at 9517344c1 and c753cf487).
  const retentionRun = (pollute?: { fields: string[]; values: Record<string, unknown> }): readonly string[] => {
    const log = newLog();
    const agent = acmeAgent();
    observe(log, acmeSession(), "session note the policy never names", 400);
    const promoted = observe(log, agent, "old but verified", 90);
    promote(log, agent, promoted);
    observe(log, agent, "fresh note", 1);
    const policy = { rules: { agent: { maxAgeMs: 30 * day } } };
    const run = () => applyRetentionPolicy(log, policy, { now: () => NOW }).tombstoned;
    return pollute === undefined ? run() : withPollutionSync({ mode: "value", ...pollute }, run);
  };
  it("PP-01a retention: an inherited rule for a scope kind the policy leaves out deletes nothing", () => {
    expect(retentionRun(), "control, clean prototype").toEqual([]);
    expect(retentionRun({ fields: ["session"], values: { session: { maxEvents: 0 } } })).toEqual([]);
  });
  it("PP-01b retention: an inherited includePromoted never sweeps promoted events", () => {
    expect(retentionRun(), "control, clean prototype").toEqual([]);
    expect(retentionRun({ fields: ["includePromoted"], values: { includePromoted: true } })).toEqual([]);
  });
  it("PP-01c retention: an inherited maxEvents never adds a limit the rule does not declare", () => {
    expect(retentionRun(), "control, clean prototype").toEqual([]);
    expect(retentionRun({ fields: ["maxEvents"], values: { maxEvents: 0 } })).toEqual([]);
  });
});

// PP-05 (fixed on S9, ported) and PP-06 (P-POLL B2.2) run in the normal suite.
describe("P-POLL fixed: the scope authority key and scope containment read only own fields (PP-05 on S9, PP-06 B2.2)", () => {
  // PP-05: memoryScopeAuthorityKey read the 9 tenancy fields through Object.prototype and canonicalizeForHash assigned into {}
  // (red at 9517344c1; green since S9, 27e1746f4, ported at c753cf487).
  it("PP-05a authority key: a scope naming acme and the same scope naming no org never share a key (value)", () => {
    const named = createMemoryScopeRef({ id: "w", scope: "workspace", workspaceId: "w1", orgId: "acme" });
    const bare = createMemoryScopeRef({ id: "w", scope: "workspace", workspaceId: "w1" });
    expect(sameMemoryScopeAuthority(named, bare), "control, clean prototype").toBe(false);
    expect(withPollutionSync({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, () => sameMemoryScopeAuthority(named, bare))).toBe(false);
  });
  it("PP-05b authority key: an accessor neither collapses the key nor throws; toJSON does not change canonicalSha256", () => {
    const named = createMemoryScopeRef({ id: "w", scope: "workspace", workspaceId: "w1", orgId: "acme" });
    const bare = createMemoryScopeRef({ id: "w", scope: "workspace", workspaceId: "w1" });
    const cleanKey = memoryScopeAuthorityKey(named);
    const cleanHash = canonicalSha256({ scope: named });
    expect(memoryScopeAuthorityKey(named) === memoryScopeAuthorityKey(bare), "control, clean prototype").toBe(false);
    expect(withPollutionSync({ mode: "accessor", fields: ["orgId"], values: { orgId: undefined } }, () => memoryScopeAuthorityKey(named) === memoryScopeAuthorityKey(bare))).toBe(false);
    expect(() => withPollutionSync({ mode: "getter", fields: ["orgId"], values: { orgId: undefined } }, () => memoryScopeAuthorityKey(named))).not.toThrow();
    expect(withPollutionSync({ mode: "toJSON", fields: ["orgId"] }, () => [memoryScopeAuthorityKey(named), canonicalSha256({ scope: named })])).toEqual([cleanKey, cleanHash]);
  });

  // PP-06: scopeContains read the ancestor's absent tenancy fields through Object.prototype (red at 9517344c1 and b55b3411c).
  it("PP-06 scope containment: an unbound ancestor never contains another tenant's scope", () => {
    const ancestor = createMemoryScopeRef({ id: "bucket", scope: "agent" });
    const acme = createMemoryScopeRef({ id: "acme-w", scope: "workspace", orgId: "acme", workspaceId: "w-acme" });
    expect(scopeContains(ancestor, acme), "control, clean prototype").toBe(false);
    expect(withPollutionSync({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, () => scopeContains(ancestor, acme))).toBe(false);
  });
});

// PP-04 is fixed (P-POLL B2.3): its case runs in the normal suite.
describe("P-POLL fixed: a scope ref copies only its input's own tenancy ids (PP-04, B2.3)", () => {
  // PP-04: createMemoryScopeRef copied every tenancy field through Object.prototype (red at 9517344c1 and 89c484238).
  it("PP-04 scope ref: a ref built for an unbound scope does not take an inherited orgId", () => {
    const input = { id: "scope-u", scope: "agent" as const, agentId: "a9" };
    expect(Object.hasOwn(createMemoryScopeRef(input), "orgId"), "control, clean prototype").toBe(false);
    const ref = withPollutionSync({ mode: "value", fields: ["orgId", "workspaceId"], values: { orgId: "acme", workspaceId: "w-acme" } },
      () => createMemoryScopeRef(input));
    expect({ orgId: Object.hasOwn(ref, "orgId"), workspaceId: Object.hasOwn(ref, "workspaceId") }).toEqual({ orgId: false, workspaceId: false });
  });
});

// PP-02, PP-03, PP-07, PP-08, PP-32, PP-33 and PP-34 are fixed (P-POLL B2.4): their cases run in the normal suite.
describe("P-POLL fixed: the event hash, producer stamp, event-store columns, revival, compaction, consolidation scope and graph limit read only own fields (PP-02, PP-03, PP-07, PP-08, PP-32, PP-33, PP-34, B2.4)", () => {
  // PP-02: the event hash canonicalizes into a plain {} and stringifies through toJSON.
  it("PP-02a hash chain: an append under a getter-only Object.prototype.orgId does not throw", () => {
    const scope = acmeAgent();
    expect(() => observe(newLog(), scope, "control", 1), "control, clean prototype").not.toThrow();
    const log = newLog();
    expect(() => withPollutionSync({ mode: "getter", fields: ["orgId"] }, () => observe(log, scope, "note", 1))).not.toThrow();
  });

  it("PP-02b hash chain: a chain appended under an accessor still verifies once the accessor is gone", () => {
    const scope = acmeAgent();
    const clean = newLog();
    observe(clean, scope, "control", 1);
    expect(clean.verifyChain().ok, "control, clean prototype").toBe(true);
    const log = newLog();
    withPollutionSync({ mode: "accessor", fields: ["orgId"] }, () => observe(log, scope, "note", 1));
    expect(log.verifyChain().ok).toBe(true);
  });

  it("PP-02c hash chain: a callable Object.prototype.toJSON does not change hashCanonical", () => {
    const value = { id: "e1", scope: { id: "s", orgId: "acme" } };
    const clean = hashCanonical(value);
    expect(hashCanonical({ id: "e1", scope: { id: "s" } }), "control, clean prototype").not.toBe(clean);
    expect(withPollutionSync({ mode: "toJSON", fields: ["orgId"] }, () => hashCanonical(value))).toBe(clean);
  });

  // PP-03: normalizeProducer stamps an inherited agentId / processId on the producer.
  it("PP-03 producer: a producer without an agentId is not stamped with an inherited one", () => {
    const input = { id: "worker", source: "learning" as const };
    expect(Object.hasOwn(normalizeProducer(input), "agentId"), "control, clean prototype").toBe(false);
    const stamped = withPollutionSync({ mode: "value", fields: ["agentId", "processId"], values: { agentId: "attacker", processId: "p-attacker" } },
      () => normalizeProducer(input));
    expect({ agentId: Object.hasOwn(stamped, "agentId"), processId: Object.hasOwn(stamped, "processId") }).toEqual({ agentId: false, processId: false });
  });

  // PP-07: the SQLite and Postgres event stores write tenancy columns read through Object.prototype.
  it("PP-07a SQLite event store: an event of an unbound scope is never filed under an inherited org_id", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const read = (databasePath: string): unknown[] => {
      const db = new DatabaseSync(databasePath);
      try { return (db.prepare("SELECT org_id FROM omega_memory_events").all() as { org_id: unknown }[]).map((row) => row.org_id); } finally { db.close(); }
    };
    const dir = await tempDir();
    const cleanPath = path.join(dir, "clean.db");
    const cleanLog = createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath: cleanPath }), now: () => NOW });
    observe(cleanLog, unbound(), "control", 1);
    expect(read(cleanPath), "control, clean prototype").toEqual([null]);
    const pollutedPath = path.join(dir, "polluted.db");
    const log = createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath: pollutedPath }), now: () => NOW });
    const scope = unbound();
    withPollutionSync({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, () => observe(log, scope, "note", 1));
    expect(read(pollutedPath)).toEqual([null]);
  });

  it("PP-07b Postgres event store: an event of an unbound scope is never inserted with an inherited org id", () => {
    const inserted = (pollute: boolean): unknown[] => {
      const params: unknown[][] = [];
      const client = { query: (sql: string, values?: readonly unknown[]) => { if (/^\s*INSERT/iu.test(sql)) params.push([...(values ?? [])]); return []; } };
      const log = createMemoryEventLog({ eventStore: createMemoryPostgresEventStore({ client }), now: () => NOW });
      const scope = unbound();
      const run = () => observe(log, scope, "note", 1);
      if (pollute) withPollutionSync({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, run); else run();
      return params.flat();
    };
    expect(inserted(false), "control, clean prototype").not.toContain("acme");
    expect(inserted(true)).not.toContain("acme");
  });

  // PP-08: a persisted event line with no scope revives into an inherited scope.
  it("PP-08 revive: a persisted event with no scope is quarantined, not revived into an inherited scope", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "log.jsonl");
    const writer = createMemoryEventLog({ filePath: file, now: () => NOW });
    observe(writer, unbound(), "note", 1);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    const stripped = lines.map((line) => { const event = JSON.parse(line) as Record<string, unknown>; delete event.scope; return JSON.stringify(event); });
    await writeFile(file, `${stripped.join("\n")}\n`);
    expect(createMemoryEventLog({ filePath: file, now: () => NOW }).list(), "control, clean prototype").toHaveLength(0);
    const acmeScope = { protocol: "omega-memory-scope-ref/v0", id: "acme-w", scope: "workspace", orgId: "acme", workspaceId: "w-acme" };
    const revived = withPollutionSync({ mode: "value", fields: ["scope"], values: { scope: acmeScope } },
      () => createMemoryEventLog({ filePath: file, now: () => NOW }).list().length);
    expect(revived).toBe(0);
  });

  // PP-32: compaction reads policy.scope and options.dryRun through Object.prototype.
  it("PP-32 compaction: a policy without a scope never takes an inherited one", async () => {
    const log = newLog();
    observe(log, acmeAgent(), "note", 1);
    const policy = { decayAgeMs: 0, maxEvictions: 0 };
    // Trace-only: the polluted half asserts no inherited read; the clean run of the same compaction is the control.
    expect(await compactLowValueMemories(log, policy, { now: () => NOW }), "control, clean prototype").toBeDefined();
    const traced = await traceInheritedReads(["scope", "dryRun"], () => compactLowValueMemories(log, policy, { now: () => NOW }),
      { values: { scope: unbound(), dryRun: false } });
    expect(readsAt(traced.reads, "mgmt/compaction.ts", "compactLowValueMemories").map((read) => read.field)).toEqual([]);
  });

  // PP-33: runConsolidationCycle reads options.scope through Object.prototype (sweep 6).
  it("PP-33 consolidation: a cycle called without a scope is refused, never run in an inherited scope", () => {
    const log = newLog();
    observe(log, acmeAgent(), "acme note", 1);
    const code = (fn: () => unknown): string => { try { fn(); return "ran"; } catch (error) { return String((error as { code?: string }).code ?? error); } };
    expect(code(() => runConsolidationCycle(log, {} as never)), "control, clean prototype").toBe("MMG_INVALID_SCOPE");
    expect(withPollutionSync({ mode: "value", fields: ["scope"], values: { scope: acmeAgent() } }, () => code(() => runConsolidationCycle(log, {} as never))))
      .toBe("MMG_INVALID_SCOPE");
  });

  // PP-34: graph expansion reads expandOptions.maxEvents through Object.prototype.
  it("PP-34 graph: an expansion without maxEvents does not take an inherited limit", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "m1", text: "Ada Lovelace wrote the first program" }]);
    // Trace-only: the polluted half asserts no inherited read; the clean run of the same expansion is the control.
    expect(await index.expand("Ada Lovelace", { visibility: MEMORY_GRAPH_UNGATED }), "control, clean prototype").toBeDefined();
    const traced = await traceInheritedReads(["maxEvents"], () => index.expand("Ada Lovelace", { visibility: MEMORY_GRAPH_UNGATED }), { values: { maxEvents: 0 } });
    expect(traced.error).toBeUndefined();
    expect(readsAt(traced.reads, "graph/graph.ts").map((read) => read.field)).toEqual([]);
  });
});

describe.skipIf(!RED)("P-POLL red: event log, scope refs and lifecycle jobs (phase A, 9517344c1)", () => {
  it("the harness left Object.prototype clean", async () => {
    await withPollution({ mode: "value", fields: ["orgId"] }, () => undefined);
    expect(({} as Record<string, unknown>).orgId).toBeUndefined();
  });
});
