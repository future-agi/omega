/**
 * The conformance kit's identity arms (`memory-store-conformance-identity.ts`). A store that ignores the
 * caller's identity on `list` or `delete` hands one tenant every other tenant's records; the kit must say
 * FAIL and name the arm, while a store that applies it, the reference itself, still passes. Each failing
 * store differs from a passing one in exactly one method, so the arm that goes red is the one it names.
 */
import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact, type MemoryStoreConformanceReport } from "./memory-store-conformance.js";
import { memoryStoreIdentitySharedInputs, memoryStoreTenantIdentity } from "./memory-store-conformance-identity.js";
import {
  InMemoryMemoryStore,
  MemorySnapshotBundleStore,
  memoryRecordVisibleToScopeIdentity,
  memorySnapshotBundleFingerprint,
  type MemoryScopeIdentity,
  type MemorySnapshotBundle,
  type MemoryStore
} from "./stores/memory.js";
import { memoryCallerIdentity, memoryCallerMayDelete, type MemoryIdentityOptions, type MemoryTenancy } from "./stores/memory-tenant-gate.js";
import { createForgeEmbedder } from "./testing/forge-embedder.js";
import type { MemoryRecord } from "./types.js";

const LEGS = { embedder: createForgeEmbedder(32) };
const IDENTITY_ARMS = ["identity-alive-list", "identity-alive-delete", "identity-list", "identity-delete"];

/**
 * A base-only subject: an `InMemoryMemoryStore` seeded with the kit's records, reshaped by `wrap`. The kit runs it, and
 * its reference, in `tenancy` (the kit's own default, `"single-org"`, when left out): `create` gets it in `legs`.
 */
async function run(name: string, wrap: (store: InMemoryMemoryStore) => MemoryStore, tenancy?: MemoryTenancy): Promise<MemoryStoreConformanceReport> {
  return runMemoryStoreConformance(
    {
      name,
      legs: "none",
      async create(legs, bundle) {
        const store = new InMemoryMemoryStore(legs);
        await seedMemoryStoreExact(store, bundle);
        return wrap(store);
      }
    },
    tenancy === undefined ? LEGS : { ...LEGS, tenancy }
  );
}

function arm(report: MemoryStoreConformanceReport, name: string) {
  const found = report.arms.find((candidate) => candidate.arm === name);
  expect(found, `arm ${name}`).toBeDefined();
  return found!;
}

describe("conformance kit: list and delete acting for a caller", () => {
  it("the reference store passes all four identity arms, and each instrument shows the identity moves its answers", async () => {
    const report = await run("in-memory", (store) => store);
    expect(report.verdict).toBe("PASS-BASE-ONLY");
    expect(report.arms.map((entry) => entry.arm).filter((name) => name.startsWith("identity"))).toEqual(IDENTITY_ARMS);
    for (const name of IDENTITY_ARMS) {
      expect(arm(report, name).ok, name).toBe(true);
    }
    expect(arm(report, "identity-alive-list").identical).toBe(false);
    expect(arm(report, "identity-alive-delete").identical).toBe(false);
  });

  it("a store whose list and delete ignore { identity } fails both arms, though its search is the reference's", async () => {
    const report = await run("ignores-identity", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope) => store.list(scope),
      delete: (id) => store.delete(id)
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "base").identical).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    expect(arm(report, "identity-list").identical).toBe(false);
    expect(arm(report, "identity-delete").identical).toBe(false);
    expect(report.reasons).toEqual([
      "arm identity-list expected identical and observed different",
      "arm identity-delete expected identical and observed different"
    ]);
  });

  it("a store whose delete alone ignores { identity } fails the delete arm alone", async () => {
    const report = await run("delete-ignores-identity", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope, options) => store.list(scope, options),
      delete: (id) => store.delete(id)
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(true);
    expect(arm(report, "identity-delete").ok).toBe(false);
  });

  it("a store that reads a present but undefined identity as the administrator's call fails both arms", async () => {
    // The dropped tenant id: `{ identity: undefined }` must act as an empty identity does, not for every tenant.
    const naive = <T extends MemoryIdentityOptions>(options: T | undefined): T | undefined =>
      options?.identity === undefined ? undefined : options;
    const report = await run("undefined-is-admin", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope, options) => store.list(scope, naive(options)),
      delete: (id, options) => store.delete(id, naive(options))
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(false);
    expect(arm(report, "identity-list").deltaQueries).toBe(1);
    expect(arm(report, "identity-delete").ok).toBe(false);
  });

  it("a read-only connector is asked only to list: its report has no delete arms", async () => {
    const report = await runMemoryStoreConformance(
      { name: "snapshot-bundle", legs: "none", create: (_legs, bundle) => new MemorySnapshotBundleStore(bundle) },
      LEGS
    );
    expect(report.verdict).toBe("PASS-BASE-ONLY");
    expect(arm(report, "identity-list").ok).toBe(true);
    expect(report.arms.some((entry) => entry.arm.endsWith("-delete"))).toBe(false);
  });
});

/*
 * Delete authority (S4). The REAL world holds `global` records the tenants see; with an identity, no caller may
 * delete one. Each store below differs from the reference in one method and must get FAIL on the arm that
 * method answers; the reference still passes (the first test above). Without these records in the world, all
 * three would pass the kit.
 */
describe("conformance kit: seeing a shared record is not owning it", () => {
  /** Finds `id` the administrator's way, for a store whose own delete rule is under test. */
  const find = async (store: InMemoryMemoryStore, id: string) => (await store.list()).find((record) => record.id === id);

  it("a store that lets a tenant delete any record it may see, global ones included, fails identity-delete", async () => {
    const report = await run("deletes-what-it-sees", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope, options) => store.list(scope, options),
      delete: async (id, options) => {
        const identity = memoryCallerIdentity(options);
        if (identity === undefined) return store.delete(id, options);
        const record = await find(store, id);
        return record !== undefined && memoryRecordVisibleToScopeIdentity(record, identity) ? store.delete(id) : false;
      }
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(true);
    expect(arm(report, "identity-delete").ok).toBe(false);
    expect(report.reasons).toEqual(["arm identity-delete expected identical and observed different"]);
  });

  it("a store that takes a global record carrying one of the caller's ids for the caller's own fails identity-delete", async () => {
    const report = await run("global-with-my-id-is-mine", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope, options) => store.list(scope, options),
      delete: async (id, options) => {
        const identity = memoryCallerIdentity(options);
        const record = identity === undefined ? undefined : await find(store, id);
        if (identity === undefined || record === undefined || record.scope !== "global") return store.delete(id, options);
        const carries = (["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const).some(
          (field) => record[field] !== undefined && record[field] === identity[field]
        );
        return carries && memoryRecordVisibleToScopeIdentity(record, identity) ? store.delete(id) : false;
      }
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(true);
    expect(arm(report, "identity-delete").ok).toBe(false);
  });

  // S4 final verification (N3). The world's only `global` record naming a tenant id named A's workspace, so a store
  // keying ownership on the org, agent or owner passed. A run writes a `global` record under every id it names, and the
  // world now holds one, with each tenant naming all five ids.
  it.each(["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const)(
    "a store that takes a global record naming the caller's %s for the caller's own fails identity-delete",
    async (field) => {
      const report = await run(`global-with-my-${field}-is-mine`, (store) => ({
        put: (input, options) => store.put(input, options),
        search: (query) => store.search(query),
        list: (scope, options) => store.list(scope, options),
        delete: async (id, options) => {
          const identity = memoryCallerIdentity(options);
          const record = identity === undefined ? undefined : await find(store, id);
          if (identity === undefined || record === undefined || record.scope !== "global") return store.delete(id, options);
          const carries = record[field] != null && record[field] === identity[field];
          return carries && memoryRecordVisibleToScopeIdentity(record, identity) ? store.delete(id) : false;
        }
      }));
      expect(report.verdict).toBe("FAIL");
      expect(arm(report, "identity-list").ok).toBe(true);
      expect(arm(report, "identity-delete").ok).toBe(false);
      expect(report.reasons).toEqual(["arm identity-delete expected identical and observed different"]);
    }
  );

  // S4 round 5 (K1). The world's `global` records named the workspace alone or every id at once, so a store that takes
  // a `global` record naming ONLY the caller's owner, org, agent or session for the caller's own met none and passed.
  // The world now holds a `global` record filed under each single id tenant A names.
  it.each(["ownerId", "orgId", "agentId", "sessionId"] as const)(
    "a store that takes a global record naming only the caller's %s for the caller's own fails identity-delete",
    async (field) => {
      const ids = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;
      const report = await run(`global-with-only-my-${field}-is-mine`, (store) => ({
        put: (input, options) => store.put(input, options),
        search: (query) => store.search(query),
        list: (scope, options) => store.list(scope, options),
        delete: async (id, options) => {
          const identity = memoryCallerIdentity(options);
          const record = identity === undefined ? undefined : await find(store, id);
          if (identity === undefined || record === undefined || record.scope !== "global") return store.delete(id, options);
          const onlyMine = ids.filter((name) => record[name] != null).join() === field && record[field] === identity[field];
          return onlyMine && memoryRecordVisibleToScopeIdentity(record, identity) ? store.delete(id) : false;
        }
      }));
      expect(report.verdict).toBe("FAIL");
      expect(arm(report, "identity-list").ok).toBe(true);
      expect(arm(report, "identity-delete").ok).toBe(false);
      expect(report.reasons).toEqual(["arm identity-delete expected identical and observed different"]);
    }
  );

  // S4 round 5 (K1). The world's owner-less session note stored its owner as `null`, so a store that takes a session
  // note with NO owner key for the caller's own, whenever the caller names its session, met none and passed. The world
  // now holds both spellings.
  it("a store that takes a session note with no owner (absent, not null) for a caller naming its session fails identity-delete", async () => {
    const report = await run("absent-owner-is-mine", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope, options) => store.list(scope, options),
      delete: async (id, options) => {
        const identity = memoryCallerIdentity(options);
        const record = identity === undefined ? undefined : await find(store, id);
        const ownerAbsent =
          record !== undefined && record.scope === "session" && record.ownerId === undefined && record.sessionId === identity?.sessionId;
        return ownerAbsent ? store.delete(id) : store.delete(id, options);
      }
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(true);
    expect(arm(report, "identity-delete").ok).toBe(false);
    expect(report.reasons).toEqual(["arm identity-delete expected identical and observed different"]);
  });

  it("a store that counts an owner given as null on both sides as the caller's own fails identity-delete", async () => {
    // Reads treat a session record's null owner as none, so the record is shared by whoever names the session. This
    // store differs from the reference only there: it takes such a record for a caller that also names a null owner.
    const report = await run("null-owner-is-mine", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: (scope, options) => store.list(scope, options),
      delete: async (id, options) => {
        const identity = memoryCallerIdentity(options);
        const record = identity === undefined ? undefined : await find(store, id);
        const nullOnBothSides =
          record !== undefined && record.scope === "session" && record.sessionId === identity?.sessionId && record.ownerId === null && identity?.ownerId === null;
        return nullOnBothSides ? store.delete(id) : store.delete(id, options);
      }
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(true);
    expect(arm(report, "identity-delete").ok).toBe(false);
    expect(report.reasons).toEqual(["arm identity-delete expected identical and observed different"]);
  });

  it("a store whose list for a caller drops the global records it may see fails identity-list", async () => {
    const report = await run("hides-global-records", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: async (scope, options) =>
        (await store.list(scope, options)).filter((record) => memoryCallerIdentity(options) === undefined || record.scope !== "global"),
      delete: (id, options) => store.delete(id, options)
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(false);
    expect(arm(report, "identity-delete").ok).toBe(true);
  });
});

/*
 * S4 round 6 (K2, K3, K4). Each store below is the reference, except that its delete for a caller also takes the
 * records one rule names, every one of them a record that is not the caller's own. The kit must FAIL each on
 * `identity-delete` alone (or, for the list rule, on `identity-list` alone).
 */
describe("conformance kit: the shared records a run writes, and ids another organization reuses", () => {
  const IDS = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;
  type Id = (typeof IDS)[number];
  const BINDING: Record<string, readonly Id[]> = {
    user: ["ownerId"],
    org: ["orgId"],
    workspace: ["workspaceId"],
    agent: ["agentId"],
    session: ["sessionId", "ownerId"]
  };
  type Input = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
  const named = (record: Input) => IDS.filter((field) => record[field] != null);
  const same = (record: Input, identity: MemoryScopeIdentity, field: Id) =>
    record[field] != null && identity[field] != null && record[field] === identity[field];
  const ownerless = (record: Input) => record.scope === "session" && record.ownerId == null;
  const sees = (record: Input, identity: MemoryScopeIdentity) =>
    memoryRecordVisibleToScopeIdentity({ ...record, id: "probe", createdAt: "", updatedAt: "" }, identity);
  const subsets = <T>(items: readonly T[]): T[][] =>
    items.reduce<T[][]>((sets, item) => [...sets, ...sets.map((set) => [...set, item])], [[]]);

  type Takes = (record: MemoryRecord, identity: MemoryScopeIdentity) => boolean;
  // The administrator's read and delete, in either tenancy: a multi-tenant store refuses a call with no identity.
  const ALL_TENANTS = { allTenants: true } as const;
  const ADMINISTRATOR = { allTenants: true, actor: { agentId: "kit-test-administrator" } } as const;
  /** `store`, except that a delete for a caller also removes the records `takes` names. */
  const withAlsoTakes = (store: InMemoryMemoryStore, takes: Takes): MemoryStore => ({
    put: (input, options) => store.put(input, options),
    search: (query) => store.search(query),
    list: (scope, options) => store.list(scope, options),
    delete: async (id, options) => {
      const identity = memoryCallerIdentity(options);
      if (identity === undefined) return store.delete(id, options);
      const record = (await store.list(undefined, ALL_TENANTS)).find((candidate) => candidate.id === id);
      return record !== undefined && takes(record, identity) ? store.delete(id, ADMINISTRATOR) : store.delete(id, options);
    }
  });
  /** The reference, except that a delete for a caller also removes the records `takes` names. */
  const alsoTakes = (name: string, takes: Takes, tenancy?: MemoryTenancy) => run(name, (store) => withAlsoTakes(store, takes), tenancy);
  const failsDeleteAlone = (report: MemoryStoreConformanceReport) => {
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(true);
    expect(arm(report, "identity-delete").ok).toBe(false);
    expect(report.reasons).toEqual(["arm identity-delete expected identical and observed different"]);
  };

  it("the world holds a global record under every set of A's ids, nine owner-less session notes and five records of another tenant under A's binding ids", () => {
    const a = memoryStoreTenantIdentity({ org: "org-alpha", agent: "agent-alpha", ws: "ws-alpha" });
    const inputs = memoryStoreIdentitySharedInputs(a);
    expect(inputs).toHaveLength(46);
    const globals = inputs.filter((record) => record.scope === "global");
    expect(globals.map((record) => named(record).join("+")).sort()).toEqual(subsets(IDS).map((set) => set.join("+")).sort());
    expect(globals.every((record) => named(record).every((field) => record[field] === a[field]))).toBe(true);
    const notes = inputs.filter(ownerless);
    expect(notes.map((record) => named(record).join("+")).sort()).toEqual(
      ["", "", ...subsets(["orgId", "workspaceId", "agentId"] as const).slice(1).map((set) => set.join("+"))]
        .map((ids) => (ids === "" ? "sessionId" : `${ids}+sessionId`))
        .sort()
    );
    expect(notes.filter((record) => named(record).length === 1).map((record) => ("ownerId" in record ? record.ownerId : "absent"))).toEqual([null, "absent"]);
    const reused = inputs.filter((record) => record.scope !== "global" && !ownerless(record));
    expect(reused.map((record) => record.scope)).toEqual(["user", "org", "workspace", "agent", "session"]);
    for (const record of reused) {
      expect(BINDING[record.scope]!.every((field) => record[field] === a[field]), record.scope).toBe(true);
      expect(sees(record, a), record.scope).toBe(false);
    }
  });

  // K2. A run with no user writes an owner-less session note under its agent, and under its org and workspace when it
  // has them (packages/core/src/runtime.ts:5029-5040). The world's owner-less notes named their session alone, and only
  // callers naming nothing else tried them, so a store that took such a note for a caller naming the same agent, org or
  // workspace passed, and so did one that took it for a caller with an owner.
  it.each(["agentId", "orgId", "workspaceId"] as const)(
    "a store that takes an owner-less session note naming the caller's %s for the caller's own fails identity-delete",
    async (field) => {
      failsDeleteAlone(
        await alsoTakes(`ownerless-note-with-my-${field}-is-mine`, (record, identity) => ownerless(record) && same(record, identity, field) && sees(record, identity))
      );
    }
  );

  it("a store that takes an owner-less note in the caller's session for a caller that has an owner fails identity-delete", async () => {
    failsDeleteAlone(
      await alsoTakes("ownerless-note-in-my-session-is-mine", (record, identity) => ownerless(record) && same(record, identity, "sessionId") && identity.ownerId != null)
    );
  });

  it("a store whose session tenant key is the owner, or the org when there is no owner, fails identity-delete", async () => {
    const key = (ids: { readonly ownerId?: string | null; readonly orgId?: string | null }) => ids.ownerId ?? ids.orgId;
    failsDeleteAlone(
      await alsoTakes("session-key-owner-or-org", (record, identity) =>
        record.scope === "session" && same(record, identity, "sessionId") && key(record) != null && key(record) === key(identity) && sees(record, identity)
      )
    );
  });

  // K3. The world's `global` records were filed under no id, one id or all five, so a store that took a `global`
  // record naming exactly two, three or four of the caller's ids for the caller's own passed.
  it("a store that takes a global record naming exactly a given set of the caller's ids fails identity-delete, for each of the 25 sets of two, three or four", async () => {
    const sets = subsets(IDS).filter((set) => set.length >= 2 && set.length <= 4);
    expect(sets).toHaveLength(25);
    const verdicts: string[] = [];
    for (const set of sets) {
      const report = await alsoTakes(`global-under-${set.join("-")}-is-mine`, (record, identity) =>
        record.scope === "global" && named(record).join() === set.join() && set.every((field) => same(record, identity, field)) && sees(record, identity)
      );
      verdicts.push(`${set.join("+")}: ${report.verdict} identity-list ${arm(report, "identity-list").ok} identity-delete ${arm(report, "identity-delete").ok}`);
    }
    expect(verdicts).toEqual(sets.map((set) => `${set.join("+")}: FAIL identity-list true identity-delete false`));
  }, 30_000); // 25 sets of writes through the default write gate, which now scans twelve more languages: past the 5 s default under load

  it("a store that takes a global record naming two or more of the caller's ids, but not all five, fails identity-delete", async () => {
    failsDeleteAlone(
      await alsoTakes("global-under-several-of-my-ids-is-mine", (record, identity) => {
        const ids = named(record);
        return record.scope === "global" && ids.length >= 2 && ids.length < 5 && ids.every((field) => same(record, identity, field)) && sees(record, identity);
      })
    );
  });

  // K4. Tenants A and B share no id, so a store whose delete checked the binding ids alone, as
  // `DELETE ... WHERE id = ? AND agent_id = ?` does, and skipped the org boundary and the other ids, passed. So did a
  // list that read tenant-bound records by binding id alone, which hands one org another org's records.
  it("a store whose delete checks only the record's binding ids, not whether the caller may see it, fails identity-delete", async () => {
    failsDeleteAlone(
      await alsoTakes("binding-ids-only", (record, identity) => {
        const fields = BINDING[record.scope] ?? [];
        return fields.length > 0 && fields.every((field) => same(record, identity, field));
      })
    );
  });

  it("a store whose list for a caller reads tenant-bound records by binding id alone fails identity-list", async () => {
    const bindsTo = (record: MemoryRecord, identity: MemoryScopeIdentity) =>
      (BINDING[record.scope] ?? []).every((field) =>
        record.scope === "session" && field === "ownerId" ? (record.ownerId ?? undefined) === (identity.ownerId ?? undefined) : same(record, identity, field)
      );
    const report = await run("lists-by-binding-id", (store) => ({
      put: (input, options) => store.put(input, options),
      search: (query) => store.search(query),
      list: async (scope, options) => {
        const identity = memoryCallerIdentity(options);
        const all = await store.list(scope);
        return identity === undefined ? all : all.filter((record) => (record.scope === "global" ? sees(record, identity) : bindsTo(record, identity)));
      },
      delete: (id, options) => store.delete(id, options)
    }));
    expect(report.verdict).toBe("FAIL");
    expect(arm(report, "identity-list").ok).toBe(false);
    expect(arm(report, "identity-delete").ok).toBe(true);
    expect(report.reasons).toEqual(["arm identity-list expected identical and observed different"]);
  });

  // The kit is a set of checks, not a proof: it compares a store's answers with the reference's on these records. One
  // other delete rule per tenancy is known to pass, each sparing `global` records and owner-less `session` notes: in a
  // single-org run, take any other record the caller sees that names no orgId or the caller's; in a multi-tenant run,
  // refuse a caller naming no orgId as the reference does, and else take any other record the caller sees that names
  // the caller's orgId. Where either differs from the reference, the record's binding id is `null` and so is the
  // caller's: the reference keeps the record and the rule deletes it (the test after these two checks that over a pool
  // of records and callers). The kit writes its world with the reference's `put`, which refuses such a record, so the
  // world holds none; `restoreSnapshot` accepts one, and this test restores one per scope. S4's rule, any other record
  // the caller sees, fails a multi-tenant run: the reference keeps the kit's agent notes, which name no org. It passes a
  // single-org run. T1 FIX2: a caller naming no orgId no longer sees a record that names one, so the reference and
  // both rules keep that record.
  const namesOrg = (value: unknown) => typeof value === "string" && value.length > 0;
  const seesUnshared: Takes = (record, identity) => record.scope !== "global" && !ownerless(record) && sees(record, identity);
  const knownRule = (tenancy: MemoryTenancy): Takes =>
    tenancy === "single-org"
      ? (record, identity) => seesUnshared(record, identity) && (!namesOrg(record.orgId) || record.orgId === identity.orgId)
      : (record, identity) => seesUnshared(record, identity) && namesOrg(identity.orgId) && record.orgId === identity.orgId;
  const knownOtherRule = async (tenancy: MemoryTenancy) => {
    const takes = knownRule(tenancy);
    expect((await alsoTakes(`known-rule-${tenancy}`, takes, tenancy)).verdict).toBe("PASS-BASE-ONLY");
    if (tenancy === "multi-tenant") failsDeleteAlone(await alsoTakes("sees-and-not-shared", seesUnshared, tenancy));
    const fresh = () => new InMemoryMemoryStore({ embedder: null, lexical: null, tenancy });
    if (tenancy === "single-org") {
      // T1 FIX2: a caller naming its owner and no org cannot see a record `put` writes naming an org.
      // The reference, the known rule and S4's visibility-based rule all keep it.
      const store = fresh();
      const globex = await store.put({ scope: "user", ownerId: "ada", orgId: "globex", content: "ada's note in globex", tags: [], importance: 0.5 });
      const ada: MemoryScopeIdentity = { ownerId: "ada" };
      expect(sees(globex, ada)).toBe(false);
      expect(seesUnshared(globex, ada), "S4's rule keeps it").toBe(false);
      expect(await withAlsoTakes(store, takes).delete(globex.id, { identity: ada }), "the rule keeps it").toBe(false);
      expect(await store.delete(globex.id, { identity: ada }), "the reference keeps it").toBe(false);
      expect(await store.list()).toHaveLength(1);
    }
    for (const [scope, field] of Object.entries(BINDING).map(([scope, fields]) => [scope, fields[0]!] as const)) {
      const input = { scope, sessionId: "s", ownerId: "u", orgId: "o", workspaceId: "w", agentId: "g", content: `a ${scope} note`, tags: [], importance: 0.5 } as Input;
      for (const value of [undefined, null]) {
        const put = fresh().put({ ...input, [field]: value } as Input);
        // A multi-tenant store refuses a record naming no orgId first; otherwise the binding check does.
        if (field === "orgId" && tenancy === "multi-tenant") await expect(put, `put: ${scope} with ${field} ${String(value)}`).rejects.toMatchObject({ code: "MEMORY_SCOPE", operation: "put" });
        else await expect(put, `put: ${scope} with ${field} ${String(value)}`).rejects.toThrow(/Refusing to store a memory record/);
      }
      // The same record with its binding id `null`, through restoreSnapshot.
      const seed = fresh();
      await seed.put(input);
      const exported = JSON.parse(JSON.stringify(await seed.exportSnapshot())) as MemorySnapshotBundle;
      const records = exported.records.map((record) => ({ ...record, [field]: null }) as unknown as MemoryRecord);
      const bundle = { ...exported, records, fingerprint: memorySnapshotBundleFingerprint({ ...exported, records }) };
      const reference = fresh();
      const lazy = fresh();
      await reference.restoreSnapshot(bundle);
      await lazy.restoreSnapshot(bundle);
      const [record] = await reference.list(undefined, ALL_TENANTS);
      expect(record?.[field], `restoreSnapshot: ${scope} with ${field} null`).toBeNull();
      const caller = Object.fromEntries(IDS.map((id) => [id, record![id]])) as unknown as MemoryScopeIdentity;
      expect(caller[field], scope).toBeNull();
      if (field === "orgId" && tenancy === "multi-tenant") {
        // An `org` record's binding id is its org: a caller whose org is `null` and who names other ids is refused by
        // both, before the record is looked at (S4b), and so is its list (ruling 2); the administrator's filter sees it.
        await expect(reference.list(undefined, { identity: caller }), `${scope}: its list is refused`).rejects.toMatchObject({ code: "MEMORY_SCOPE", operation: "list" });
        expect((await reference.list(undefined, { identity: caller, allTenants: true })).map((seen) => seen.id), `${scope}: the caller's filter sees it`).toEqual([record!.id]);
        await expect(reference.delete(record!.id, { identity: caller }), `${scope}: the reference refuses`).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
        await expect(withAlsoTakes(lazy, takes).delete(record!.id, { identity: caller }), `${scope}: so does the rule`).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
        expect(await lazy.list(undefined, ALL_TENANTS)).toHaveLength(1);
        continue;
      }
      expect((await reference.list(undefined, { identity: caller })).map((seen) => seen.id), `${scope}: the caller sees it`).toEqual([record!.id]);
      expect(await reference.delete(record!.id, { identity: caller }), `${scope}: the reference keeps it`).toBe(false);
      expect(await reference.list(undefined, ALL_TENANTS)).toHaveLength(1);
      expect(await withAlsoTakes(lazy, takes).delete(record!.id, { identity: caller }), `${scope}: the rule deletes it`).toBe(true);
      expect(await lazy.list(undefined, ALL_TENANTS)).toHaveLength(0);
    }
  };
  it("a store that deletes any record the caller sees that names its orgId, but global records and owner-less session notes, passes, and deletes a restored record whose binding id is null, which the reference keeps and put refuses", async () => {
    await knownOtherRule("multi-tenant");
  });
  it("single-org: a store that deletes any record the caller sees that names no orgId or the caller's, but global records and owner-less session notes, passes, and deletes a restored record whose binding id is null, which the reference keeps and put refuses", async () => {
    await knownOtherRule("single-org");
  });

  // The claim, over every record and caller built from a pool of ids, in each scope: the org absent, `null`, `""`, "x"
  // or "y", and each other id absent, `null` or "x". The reference's answer is the gate's (every shipped store calls
  // it); the rule's store deletes the record as the administrator when the rule takes it, and else asks the reference.
  it.each(["single-org", "multi-tenant"] as const)(
    "%s: where the known other rule differs from the reference, the binding id is null on both sides, the reference keeps the record and the rule deletes it",
    (tenancy) => {
      const takes = knownRule(tenancy);
      const pool = (field: Id): readonly unknown[] => (field === "orgId" ? [undefined, null, "", "x", "y"] : [undefined, null, "x"]);
      const ids = IDS.reduce<Record<string, unknown>[]>(
        (sets, field) => sets.flatMap((set) => pool(field).map((value) => (value === undefined ? set : { ...set, [field]: value }))),
        [{}]
      );
      const answer = (decide: () => boolean): boolean | "refused" => {
        try {
          return decide();
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code === "MEMORY_SCOPE" || code === "MEMORY_IDENTITY_REQUIRED") return "refused";
          throw error;
        }
      };
      let pairs = 0;
      let differ = 0;
      const wrong: string[] = [];
      for (const scope of ["global", ...Object.keys(BINDING)] as const) {
        for (const recordIds of ids) {
          const record = { id: "r", scope, content: "c", tags: [], importance: 0.5, createdAt: "", updatedAt: "", ...recordIds } as MemoryRecord;
          for (const callerIds of ids) {
            const caller = callerIds as MemoryScopeIdentity;
            pairs += 1;
            const reference = answer(() => memoryCallerMayDelete(record, { identity: caller }, tenancy));
            const rule = takes(record, caller) ? true : reference;
            if (rule === reference) continue;
            differ += 1;
            const nullOnBothSides = (BINDING[scope] ?? []).some((field) => record[field] === null && caller[field] === null);
            if (!(reference === false && rule === true && nullOnBothSides) && wrong.length < 5) {
              wrong.push(`${scope} ${JSON.stringify(recordIds)} caller ${JSON.stringify(callerIds)}: reference ${String(reference)}, rule ${String(rule)}`);
            }
          }
        }
      }
      expect(pairs).toBe(6 * 405 * 405);
      expect(differ, "the rule is not the reference").toBeGreaterThan(0);
      expect(wrong).toEqual([]);
    },
    60_000
  );
});
