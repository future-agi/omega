/**
 * P-POLL B2.1: the six pollution findings the port round 3 verify re-rated HIGH (PFL-R3-S4-N1, S4b-N1, S8b-N1, S8b-N2,
 * S9-N1 and the PFL-R2-S5-P1 residual; ruling 51(4): a cross-tenant effect is HIGH), and what the same reads gave beyond
 * them. Each is a cross-tenant read, write or delete once Object.prototype holds a tenancy or option field.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At c753cf487 every polluted half fails and every control passes. These cases are not
 * skipped: they guard the fix. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2: a fix must not rely
 * on the freeze).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "../event-log/index.js";
import { sweepLegacyOperationalLessons } from "../memory-operational-lesson-sweep.js";
import { recordOperationalLesson } from "../memory-operational-lessons.js";
import { applyRetentionPolicy } from "../mgmt/index.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  createMemoryRecord,
  memoryCallerMayDelete,
  memoryCallerMayDeleteId,
  memorySnapshotBundleFingerprint,
  memorySnapshotBundleToJson,
  memorySnapshotStateFingerprint,
  type MemorySnapshotBundle,
  type MemorySnapshotRestoreOptions
} from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const base = { tags: ["p-poll-b2"], importance: 0.5 };
const value = (fields: Record<string, unknown>, enumerable = false): PollutionOptions => ({
  mode: "value",
  fields: Object.keys(fields),
  values: fields,
  enumerable
});

/** The outcome of a call: what it returned (mapped), or the refusal's code, or its error's name. */
async function outcome<T>(call: () => Promise<T> | T, map: (result: T) => unknown = (result) => result): Promise<unknown> {
  try {
    return map(await call());
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : (error as Error).name;
  }
}

async function seeded(tenancy: "single-org" | "multi-tenant"): Promise<{ store: InMemoryMemoryStore; ids: Record<string, string> }> {
  const store = new InMemoryMemoryStore({ tenancy });
  const ids: Record<string, string> = {};
  const add = async (name: string, input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">) => {
    ids[name] = (await store.put(createMemoryRecord(input))).id;
  };
  await add("ADA_ACME", { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" });
  await add("ADA_GLOBEX", { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" });
  await add("WS_GLOBEX", { ...base, scope: "workspace", workspaceId: "wsA", orgId: "globex", content: "WS-GLOBEX note" });
  return { store, ids };
}
const held = async (store: InMemoryMemoryStore): Promise<string[]> =>
  (await store.list(undefined, { allTenants: true })).map((record) => record.id).sort();

describe("PFL-R3-S4-N1: an identity's orgId that only Object.prototype holds never owns an org's record (single-org delete)", () => {
  for (const enumerable of [false, true]) {
    const shape = enumerable ? "enumerable, as a JSON __proto__ merge writes it" : "non-enumerable";
    it(`delete(ada@acme, { identity: { ownerId: "ada" } }) keeps it while Object.prototype.orgId = "acme" (${shape})`, async () => {
      const clean = await seeded("single-org");
      expect(await clean.store.delete(clean.ids.ADA_ACME!, { identity: { ownerId: "ada" } }), CONTROL).toBe(false);
      expect(await held(clean.store), CONTROL).toContain(clean.ids.ADA_ACME);
      const { store, ids } = await seeded("single-org");
      const deleted = await withPollution(value({ orgId: "acme" }, enumerable), () => store.delete(ids.ADA_ACME!, { identity: { ownerId: "ada" } }));
      expect(deleted).toBe(false);
      expect(await held(store)).toContain(ids.ADA_ACME);
    });
  }
  it("a driver's own check (memoryCallerMayDelete, memoryCallerMayDeleteId) answers false while Object.prototype.orgId = \"acme\"", async () => {
    const record = createMemoryRecord({ ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ada@acme" });
    const options = { identity: { ownerId: "ada" } };
    expect(memoryCallerMayDelete(record, options), CONTROL).toBe(false);
    expect(await memoryCallerMayDeleteId(record.id, options, async () => [record]), CONTROL).toBe(false);
    const polluted = await withPollution(value({ orgId: "acme" }), async () => [
      memoryCallerMayDelete(record, options),
      await memoryCallerMayDeleteId(record.id, options, async () => [record])
    ]);
    expect(polluted).toEqual([false, false]);
  });
  it("an owner-less session record (shared) stays the administrator's to delete while Object.prototype.ownerId = \"ada\"", async () => {
    const record = createMemoryRecord({ ...base, scope: "session", sessionId: "s1", content: "shared session note" });
    const options = { identity: { ownerId: "ada", sessionId: "s1" } };
    expect(memoryCallerMayDelete(record, options), CONTROL).toBe(false);
    expect(withPollutionSync(value({ ownerId: "ada" }), () => memoryCallerMayDelete(record, options))).toBe(false);
  });
});

describe("PFL-R3-S4b-N1: a multi-tenant store refuses an identity whose orgId only Object.prototype holds (list, search, delete)", () => {
  const calls: Record<string, (store: InMemoryMemoryStore, ids: Record<string, string>) => Promise<unknown>> = {
    list: (store: InMemoryMemoryStore) => store.list(undefined, { identity: { ownerId: "ada" } }),
    search: (store: InMemoryMemoryStore) => store.search({ text: "note", scopes: ["user"], ownerId: "ada", limit: 10 }),
    delete: (store: InMemoryMemoryStore, ids: Record<string, string>) => store.delete(ids.ADA_ACME!, { identity: { ownerId: "ada" } })
  };
  for (const [name, call] of Object.entries(calls)) {
    it(`${name} for { ownerId: "ada" } throws MEMORY_SCOPE with and without Object.prototype.orgId = "acme"`, async () => {
      const clean = await seeded("multi-tenant");
      expect(await outcome(() => call(clean.store, clean.ids)), CONTROL).toBe("MEMORY_SCOPE");
      const { store, ids } = await seeded("multi-tenant");
      expect(await withPollution(value({ orgId: "acme" }), () => outcome(() => call(store, ids)))).toBe("MEMORY_SCOPE");
      expect(await held(store)).toContain(ids.ADA_ACME);
    });
  }
  it("beyond the finding: a list or delete with no identity of its own throws MEMORY_IDENTITY_REQUIRED while Object.prototype.identity names acme's ada", async () => {
    const { store, ids } = await seeded("multi-tenant");
    const list = () => outcome(() => store.list(undefined, {}), (records) => records.map((record) => record.content));
    const remove = () => outcome(() => store.delete(ids.ADA_ACME!, {}));
    expect([await list(), await remove()], CONTROL).toEqual(["MEMORY_IDENTITY_REQUIRED", "MEMORY_IDENTITY_REQUIRED"]);
    const identity = { ownerId: "ada", orgId: "acme" };
    expect(await withPollution(value({ identity }), async () => [await list(), await remove()])).toEqual(["MEMORY_IDENTITY_REQUIRED", "MEMORY_IDENTITY_REQUIRED"]);
    expect(await held(store)).toContain(ids.ADA_ACME);
  });
  it("beyond the finding: an inherited allTenants (with an inherited actor) never turns { ownerId: \"ada\" } into the administrator's list or delete", async () => {
    const { store, ids } = await seeded("multi-tenant");
    const list = () => outcome(() => store.list(undefined, { identity: { ownerId: "ada" } }), (records) => records.map((record) => record.content));
    const remove = () => outcome(() => store.delete(ids.ADA_GLOBEX!, { identity: { ownerId: "ada" } }));
    expect([await list(), await remove()], CONTROL).toEqual(["MEMORY_SCOPE", "MEMORY_SCOPE"]);
    const polluted = await withPollution(value({ allTenants: true, actor: { userId: "mallory" } }), async () => [await list(), await remove()]);
    expect(polluted).toEqual(["MEMORY_SCOPE", "MEMORY_SCOPE"]);
    expect(await held(store)).toEqual(Object.values(ids).sort());
  });
});

describe("PFL-R3-S8b-N1: an inherited allowOrgRehome, actor or orgId never authorises a restore that moves records to another organization", () => {
  async function acmeStore(): Promise<{ store: InMemoryMemoryStore; recordId: string; bundle: MemorySnapshotBundle }> {
    const store = new InMemoryMemoryStore();
    const record = await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ACME payroll note" }));
    return { store, recordId: record.id, bundle: await store.exportSnapshot({ label: "b2" }) };
  }
  /** The bundle with acme's record moved to globex: a sha256-v3 bundle whose fingerprint no longer matches, or a v2 one re-hashed. */
  function moved(bundle: MemorySnapshotBundle, recordId: string, version: "v3-mismatch" | "v2"): MemorySnapshotBundle {
    const records = bundle.records.map((record) => (record.id === recordId ? { ...record, orgId: "globex" } : record));
    if (version === "v3-mismatch") return { ...bundle, records };
    const v2 = { ...bundle, records, fingerprintVersion: "sha256-v2" as const };
    return { ...v2, fingerprint: memorySnapshotBundleFingerprint(v2) };
  }
  const orgOf = async (store: InMemoryMemoryStore, id: string) => (await store.list(undefined, { allTenants: true })).find((record) => record.id === id)?.orgId;
  const refusedOr = async (store: InMemoryMemoryStore, bundle: MemorySnapshotBundle, options: MemorySnapshotRestoreOptions) =>
    outcome(() => store.restoreSnapshot(bundle, options), () => "restored");

  for (const version of ["v3-mismatch", "v2"] as const) {
    const options: MemorySnapshotRestoreOptions = version === "v3-mismatch" ? { allowFingerprintMismatch: true } : {};
    it(`${version}: moving acme's record to globex is refused while Object.prototype.allowOrgRehome = true and .actor names an agent or user`, async () => {
      const clean = await acmeStore();
      expect(await refusedOr(clean.store, moved(clean.bundle, clean.recordId, version), options), CONTROL).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
      for (const actor of [{ agentId: "attacker" }, { userId: "mallory" }]) {
        const { store, recordId, bundle } = await acmeStore();
        const got = await withPollution(value({ allowOrgRehome: true, actor }), () => refusedOr(store, moved(bundle, recordId, version), options));
        expect(got, JSON.stringify(actor)).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
        expect(await orgOf(store, recordId)).toBe("acme");
      }
    });
  }
  it("an own allowOrgRehome is refused without an own actor: an actor, or an actor id, that only Object.prototype holds is no actor", async () => {
    const clean = await acmeStore();
    const bundle = moved(clean.bundle, clean.recordId, "v2");
    expect(await refusedOr(clean.store, bundle, { allowOrgRehome: true }), CONTROL).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    expect(await refusedOr(clean.store, bundle, { allowOrgRehome: true, actor: {} }), CONTROL).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    const { store, recordId, bundle: exported } = await acmeStore();
    const edited = moved(exported, recordId, "v2");
    expect(await withPollution(value({ actor: { userId: "mallory" } }), () => refusedOr(store, edited, { allowOrgRehome: true }))).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    expect(await withPollution(value({ userId: "mallory", agentId: "attacker" }), () => refusedOr(store, edited, { allowOrgRehome: true, actor: {} }))).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    expect(await orgOf(store, recordId)).toBe("acme");
  });
  it("the administrator's own allowOrgRehome and actor still re-home, audited, under the same pollution", async () => {
    const { store, recordId, bundle } = await acmeStore();
    await withPollution(value({ userId: "mallory" }), () =>
      store.restoreSnapshot(moved(bundle, recordId, "v2"), { allowOrgRehome: true, actor: { userId: "dpo@platform" } }));
    expect(await orgOf(store, recordId)).toBe("globex");
    const entry = (await store.listOperations()).filter((operation) => operation.kind === "snapshot.restore").at(-1);
    expect((entry?.metadata as { orgRehome?: { actorUserId?: unknown; actorAgentId?: unknown } } | undefined)?.orgRehome).toMatchObject({ actorUserId: "dpo@platform" });
    expect(Object.hasOwn((entry?.metadata as { orgRehome: object }).orgRehome, "actorAgentId")).toBe(false);
  });
  it("beyond the finding: a bundle that drops acme's orgId from its record is refused while Object.prototype.orgId = \"acme\" (no move hidden)", async () => {
    const stripped = (bundle: MemorySnapshotBundle, recordId: string): MemorySnapshotBundle => {
      const records = bundle.records.map((record) => {
        if (record.id !== recordId) return record;
        const { orgId: _orgId, ...rest } = record;
        return rest as MemoryRecord;
      });
      const v2 = { ...bundle, records, fingerprintVersion: "sha256-v2" as const };
      return { ...v2, fingerprint: memorySnapshotBundleFingerprint(v2) };
    };
    const clean = await acmeStore();
    expect(await refusedOr(clean.store, stripped(clean.bundle, clean.recordId), {}), CONTROL).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    const { store, recordId, bundle } = await acmeStore();
    const edited = stripped(bundle, recordId);
    expect(await withPollution(value({ orgId: "acme" }), () => refusedOr(store, edited, {}))).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    const record = (await store.list(undefined, { allTenants: true })).find((r) => r.id === recordId)!;
    expect(Object.hasOwn(record, "orgId") ? record.orgId : undefined).toBe("acme");
  });
  it("beyond the finding: the state fingerprint a restore's expectedStateFingerprint compares is the clean one while Object.prototype.orgId is set", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(createMemoryRecord({ ...base, scope: "workspace", workspaceId: "w1", content: "no-org note" }));
    const state = async () => ({ records: await store.list(undefined, { allTenants: true }), blocks: await store.listBlocks(), links: [] });
    const clean = memorySnapshotStateFingerprint(await state());
    const records = await state();
    expect(withPollutionSync(value({ orgId: "acme" }), () => memorySnapshotStateFingerprint(records))).toBe(clean);
  });
  it("beyond the finding: an unsealed bundle naming globex is refused when only Object.prototype.orgId names the restoring caller's organization", async () => {
    const source = new InMemoryMemoryStore();
    await source.put(createMemoryRecord({ ...base, scope: "user", ownerId: "bob", orgId: "globex", content: "GLOBEX note" }));
    const exported = await source.exportSnapshot({ label: "b2-unsealed" });
    const v2 = { ...exported, fingerprintVersion: "sha256-v2" as const };
    const unsealed = { ...v2, fingerprint: memorySnapshotBundleFingerprint(v2) };
    expect(await refusedOr(new InMemoryMemoryStore(), unsealed, {}), CONTROL).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    const target = new InMemoryMemoryStore();
    expect(await withPollution(value({ orgId: "globex" }), () => refusedOr(target, unsealed, {}))).toBe("MEMORY_SNAPSHOT_ORG_REHOME");
    expect(await held(target)).toEqual([]);
  });
});

describe("PFL-R3-S8b-N2: a tenancy field only Object.prototype holds never travels in a snapshot bundle", () => {
  async function noOrgBundle(): Promise<{ bundle: MemorySnapshotBundle; recordId: string }> {
    const source = new InMemoryMemoryStore();
    const record = await source.put(createMemoryRecord({ ...base, scope: "workspace", workspaceId: "w1", content: "no-org note" }));
    return { bundle: await source.exportSnapshot({ label: "b2-export" }), recordId: record.id };
  }
  const fields = { orgId: "acme", ownerId: "ada", agentId: "attacker", sessionId: "s-acme" };
  for (const [field, polluted] of Object.entries(fields)) {
    it(`a record with no own ${field} exports, fingerprints and re-imports with none while Object.prototype.${field} is set`, async () => {
      const { bundle, recordId } = await noOrgBundle();
      const exported = (b: MemorySnapshotBundle) => (memorySnapshotBundleToJson(b).records as Array<Record<string, unknown>>).find((r) => r.id === recordId)!;
      expect(Object.hasOwn(exported(bundle), field), CONTROL).toBe(false);
      expect(bundle.fingerprintVersion, CONTROL).toBe("sha256-v2");
      const fingerprints = () => [memorySnapshotBundleFingerprint(bundle), memorySnapshotBundleFingerprint({ ...bundle, fingerprintVersion: "sha256-v3" })];
      const clean = fingerprints();
      const seen = withPollutionSync(value({ [field]: polluted }), () => ({
        json: JSON.parse(JSON.stringify(exported(bundle))) as Record<string, unknown>,
        fingerprints: fingerprints()
      }));
      expect(Object.hasOwn(seen.json, field)).toBe(false);
      expect(seen.fingerprints).toEqual(clean);
    });
  }
  it("an export taken under Object.prototype.orgId = \"acme\" stays sha256-v2 and restores the record into no organization", async () => {
    const source = new InMemoryMemoryStore();
    const record = await source.put(createMemoryRecord({ ...base, scope: "workspace", workspaceId: "w1", content: "no-org note" }));
    const clean = await source.exportSnapshot({ label: "clean" });
    expect(clean.fingerprintVersion, CONTROL).toBe("sha256-v2");
    const bundle = await withPollution(value({ orgId: "acme" }), async () => JSON.parse(JSON.stringify(memorySnapshotBundleToJson(await source.exportSnapshot({ label: "polluted" })))) as MemorySnapshotBundle);
    expect(bundle.fingerprintVersion).toBe("sha256-v2");
    const target = new InMemoryMemoryStore();
    await target.restoreSnapshot(bundle);
    const restored = (await target.list(undefined, { allTenants: true })).find((r) => r.id === record.id)!;
    expect(Object.hasOwn(restored, "orgId")).toBe(false);
  });
});

describe("PFL-R3-S9-N1 (PP-01): a retention limit, rule, flag or clock the policy does not set is never read from Object.prototype", () => {
  const NOW = "2026-10-23T12:00:00.000Z";
  const producer = { id: "p-poll-b2", source: "conversation" as const };
  /** Five events in ada's user scope (acme) and three in bob's session (globex); with `clock: "system"` no `now` is passed. */
  const run = (policy: unknown, pollution?: PollutionOptions, clock: "fixed" | "system" = "fixed"): unknown => {
    const at = clock === "fixed" ? NOW : new Date().toISOString();
    const ada = createMemoryScopeRef({ id: "user-ada", scope: "user", orgId: "acme", userId: "ada" });
    const bob: OmegaMemoryScopeRef = createMemoryScopeRef({ id: "session-bob", scope: "session", orgId: "globex", sessionId: "s-bob" });
    const log = createMemoryEventLog({ now: () => at });
    for (let i = 0; i < 5; i += 1) log.append({ id: `a${i}`, kind: "observe", scope: ada, producer, recordedAt: at, content: { text: `ada ${i}` } } as never);
    for (let i = 0; i < 3; i += 1) log.append({ id: `b${i}`, kind: "observe", scope: bob, producer, recordedAt: at, content: { text: `bob ${i}` } } as never);
    const apply = () => {
      try {
        return applyRetentionPolicy(log, policy as never, clock === "fixed" ? { now: () => NOW } : {}).tombstoned;
      } catch (error) {
        return (error as { code?: unknown }).code ?? (error as Error).name;
      }
    };
    return pollution === undefined ? apply() : withPollutionSync(pollution, apply);
  };
  const yearRule = { rules: { user: { maxAgeMs: 365 * 86_400_000 } } };
  const pollutions: Array<[string, Record<string, unknown>]> = [
    ["maxEvents", { maxEvents: 0 }],
    ["maxEventsPerKind", { maxEventsPerKind: 0 }],
    ["tierFloor", { tierFloor: "durable" }],
    ["an inherited rule for a scope kind the policy leaves out", { session: { maxEvents: 0 } }]
  ];
  for (const [label, fields] of pollutions) {
    it(`a rule with only maxAgeMs = 1 year sweeps nothing while Object.prototype carries ${label}`, () => {
      expect(run(yearRule), CONTROL).toEqual([]);
      expect(run(yearRule, value(fields))).toEqual([]);
    });
  }
  it("a run whose options name no clock uses the system clock, never an inherited Object.prototype.now", () => {
    expect(run(yearRule, undefined, "system"), CONTROL).toEqual([]);
    expect(run(yearRule, value({ now: () => "2036-01-01T00:00:00.000Z" }), "system")).toEqual([]);
  });
  it("a policy with no rules of its own is refused (MMG_INVALID_POLICY) while Object.prototype.rules names one", () => {
    expect(run({}), CONTROL).toBe("MMG_INVALID_POLICY");
    expect(run({}, value({ rules: { user: { maxEvents: 0 } } }))).toBe("MMG_INVALID_POLICY");
  });
});

describe("PFL-R2-S5-P1 residual (PP-22): a tenant id only Object.prototype holds never refreshes, deletes or re-homes another tenancy's lesson", () => {
  const CONTENT = "AVOID: command `npm test` FAILED with ETIMEDOUT; rerun it with --runInBand.";
  for (const field of ["orgId", "ownerId", "sessionId"] as const) {
    it(`A's lesson names ${field}; B names only the workspace while Object.prototype.${field} is A's: A's record survives, B's is its own`, async () => {
      const write = async (pollute: boolean) => {
        const store = new InMemoryMemoryStore();
        const a = await recordOperationalLesson(store, { content: CONTENT, tags: ["failure"], importance: 0.9, agentId: "omega-chat", workspaceId: "w", [field]: "acme" });
        const b = () => recordOperationalLesson(store, { content: CONTENT, tags: ["failure"], importance: 0.9, agentId: "omega-chat", workspaceId: "w" });
        const second = pollute ? await withPollution(value({ [field]: "acme" }), b) : await b();
        const ids = (await store.list()).map((record) => record.id);
        return { aSurvives: ids.includes(a.record.id), outcome: second.outcome, bNames: Object.hasOwn(second.record, field) };
      };
      expect(await write(false), CONTROL).toEqual({ aSurvives: true, outcome: "stored", bNames: false });
      expect(await write(true)).toEqual({ aSurvives: true, outcome: "stored", bNames: false });
    });
  }
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });
  it("the legacy sweep migrates a lesson that names no agent under the fallback agent, never Object.prototype.agentId's", async () => {
    const sweep = async (pollute: boolean) => {
      const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-sweep-"));
      dirs.push(dir);
      const store = new FileMemoryStore(path.join(dir, "memory.json"));
      await store.put({
        scope: "workspace",
        workspaceId: "ws-live",
        content: "AVOID: command `shell` FAILED with error `permission denied` - try an alternative.",
        tags: ["failure"],
        importance: 0.9,
        metadata: { protocol: "omega-embodied-failure-memory/v0", polarity: "failure", ok: false, toolName: "shell", toolCallId: "legacy-shell" }
      });
      const run = () => sweepLegacyOperationalLessons(store, { fallbackAgentId: "omega-chat", now: () => Date.parse("2026-10-23T00:00:00.000Z") });
      const result = pollute ? await withPollution(value({ agentId: "mallory" }), run) : await run();
      const agents = (await store.list()).map((record) => (Object.hasOwn(record, "agentId") ? record.agentId : undefined));
      return { migrated: result.migrated, agents };
    };
    expect(await sweep(false), CONTROL).toEqual({ migrated: 1, agents: ["omega-chat"] });
    expect(await sweep(true)).toEqual({ migrated: 1, agents: ["omega-chat"] });
  });
});
