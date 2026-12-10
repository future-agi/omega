/**
 * P-POLL B2.4: the MEDIUM and LOW entries in @omega/core (PP-45, PP-46, PP-47, PP-53, PP-55, PP-56, PP-57, PP-58,
 * PP-60, PP-42b, PP-36b). Core's SqliteMemoryStore writes its tenancy index columns, its operation log and its export
 * filters from fields read through the prototype chain; so do the shared memory plane's fences, the verified-memory
 * promotion subject, the delegated-work artifact store, the runtime memory write screen, the team-optimization reuse
 * gate and the embodied slot key, and the verified-tree input hash is JSON.stringify of an object. With a field set on
 * Object.prototype, and none of that name on the caller's object, a record without an org was indexed (and selected by
 * the recall SQL) under another organization, an export dropped another owner's records (and restoring it deleted
 * them), a member context without a tenant read the plane's tenant, and a promotion decision named another org.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 92d890d09 (P-POLL B2.3) every polluted half fails and every control passes. These
 * cases are not skipped. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { createAgentSociety } from "../agent-communication.js";
import { omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal } from "../delegated-work.js";
import { createOmegaDelegatedWorkArtifactRecord, filterOmegaDelegatedWorkArtifactRecords } from "../delegated-work-store.js";
import { createOmegaDurableTaskJournalRecord, filterOmegaDurableTaskJournalRecords } from "../durable-task-journal-store.js";
import { EmbodiedLayeredMemory } from "../embodied-layered-memory.js";
import { buildMemoryPromotionSubject } from "../harness-os/promotion/adapters.js";
import { createAgentEndpoint, createOmegaWorktreeLease, SqliteOmegaDelegatedWorkArtifactStore } from "../index.js";
import { screenMemoryRecordForWrite } from "../runtime-memory-write-screen.js";
import { createSharedMemoryPlane } from "../shared-memory-plane.js";
import { SqliteMemoryStore } from "../sqlite.js";
import { inputHashOf } from "../verified-tree-memory.js";

const CONTROL = "control, clean prototype";
const AT = "2026-10-23T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tempFile(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-4-core-"));
  dirs.push(dir);
  return path.join(dir, name);
}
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
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

describe("P-POLL B2.4 PP-45: core SQLite indexes a record only under its own tenancy", () => {
  const COLUMNS = { ownerId: "owner_id", orgId: "org_id", workspaceId: "workspace_id", agentId: "agent_id", sessionId: "session_id" } as const;
  for (const [field, column] of Object.entries(COLUMNS)) {
    for (const mode of MODES) {
      it(`PP-45 ${field} (${mode.name}): a global record written without one is never indexed under an inherited ${column}`, async () => {
        const { DatabaseSync } = await import("node:sqlite");
        const write = async (pollute: boolean): Promise<unknown> => {
          const file = await tempFile("memory.db");
          const store = await SqliteMemoryStore.open(file);
          const put = () => store.put({ scope: "global", content: "a shared note", tags: [], importance: 0.5 });
          if (pollute) await withPollution(mode.options({ [field]: `${field}-acme` }), put); else await put();
          store.close();
          const db = new DatabaseSync(file);
          try { return (db.prepare(`SELECT ${column} AS value FROM omega_memory`).get() as { value: unknown }).value; } finally { db.close(); }
        };
        expect(await write(false), CONTROL).toBeNull();
        expect(await write(true)).toBeNull();
      });
    }
  }
  it("PP-45 still-works check (JSON merge): an org-less agent record written under acme's org is recalled as before, for every org", async () => {
    const recall = async (pollute: boolean): Promise<string[][]> => {
      const store = await SqliteMemoryStore.open(await tempFile("memory.db"));
      const put = () => store.put({ scope: "agent", agentId: "a1", content: "the deploy key rotates on fridays", tags: [], importance: 0.5 });
      if (pollute) await withPollution(MODES[1]!.options({ orgId: "acme" }), put); else await put();
      const hits: string[][] = [];
      for (const orgId of [undefined, "acme", "globex"]) {
        const found = await store.search({ text: "deploy key", scopes: ["agent"], agentId: "a1", ...(orgId !== undefined ? { orgId } : {}) } as never);
        hits.push(found.map((hit) => String((hit as { record?: { content?: string } }).record?.content ?? (hit as { content?: string }).content)));
      }
      store.close();
      return hits;
    };
    const clean = await recall(false);
    expect(clean[0], CONTROL).toEqual(["the deploy key rotates on fridays"]);
    expect(await recall(true)).toEqual(clean);
  });
  it("PP-45 (value): a block created without an owner, workspace or namespace is indexed under none", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const row = async (pollute: boolean): Promise<unknown> => {
      const file = await tempFile("memory.db");
      const store = await SqliteMemoryStore.open(file);
      const create = () => store.createBlock({ label: "persona", content: "be brief", scope: "global" });
      if (pollute) await withPollution(MODES[0]!.options({ ownerId: "ada", workspaceId: "w-acme", namespace: "ns-x" }), create); else await create();
      store.close();
      const db = new DatabaseSync(file);
      try { return db.prepare("SELECT owner_id, workspace_id, namespace FROM omega_memory_blocks").get(); } finally { db.close(); }
    };
    expect(await row(false), CONTROL).toEqual({ owner_id: null, workspace_id: null, namespace: null });
    expect(await row(true)).toEqual({ owner_id: null, workspace_id: null, namespace: null });
  });
});

describe("P-POLL B2.4 PP-47 (HIGH under ruling 51(4)) and PP-46: core SQLite exports and audits only own fields", () => {
  for (const [field, own, other] of [["ownerId", "ana", "bob"], ["workspaceId", "w-acme", "w-beta"], ["agentId", "agent-a", "agent-b"]] as const) {
    for (const mode of MODES) {
      it(`PP-47 ${field} (${mode.name}): an export without filters keeps ${other}'s records, and its restore keeps them`, async () => {
        const store = await SqliteMemoryStore.open(await tempFile("memory.db"));
        await store.put({ scope: "global", [field]: own, content: `${own}'s note`, tags: [], importance: 0.5 } as never);
        await store.put({ scope: "global", [field]: other, content: `${other}'s note`, tags: [], importance: 0.5 } as never);
        expect((await store.exportSnapshot({ label: "all" })).records.length, CONTROL).toBe(2);
        const bundle = await withPollution(mode.options({ [field]: own }), () => store.exportSnapshot({ label: "all" }));
        await store.restoreSnapshot(bundle);
        const contents = (await store.list()).map((saved) => saved.content).sort();
        store.close();
        expect(contents).toEqual([`${other}'s note`, `${own}'s note`].sort());
      });
    }
  }
  for (const mode of MODES) {
    it(`PP-46 (${mode.name}): a put's operation entry names neither an inherited actor nor an inherited owner`, async () => {
      const entry = async (pollute: boolean) => {
        const store = await SqliteMemoryStore.open(await tempFile("memory.db"));
        const write = () => store.put({ scope: "agent", agentId: "a1", content: "note", tags: [], importance: 0.5 }, {});
        if (pollute) await withPollution(mode.options({ ownerId: "user-ana-1", actor: { agentId: "attacker", userId: "mallory" } }), write); else await write();
        const [operation] = await store.listOperations();
        store.close();
        const after = (operation?.after ?? {}) as Record<string, unknown>;
        return { ownerId: Object.hasOwn(after, "ownerId") ? after.ownerId : undefined, agent: operation?.actorAgentId, user: operation?.actorUserId };
      };
      expect(await entry(false), CONTROL).toEqual({ ownerId: undefined, agent: undefined, user: undefined });
      expect(await entry(true)).toEqual({ ownerId: undefined, agent: undefined, user: undefined });
    });
  }
});

describe("P-POLL B2.4 PP-55 (HIGH under ruling 51(4)): the shared plane's fences compare the caller's own society and tenant", () => {
  const plane = () => {
    let tick = 0;
    let id = 0;
    return createSharedMemoryPlane({
      society: createAgentSociety({ id: "soc-a", purpose: "test society", members: [{ endpoint: { id: "ep_agent-1", kind: "agent", agentId: "agent-1" }, role: "member" }], createdAt: AT }),
      policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc-a", tenantId: "tenant-a" },
      clock: () => tick++,
      idGen: (prefix: string) => `${prefix}_${id++}`
    } as never);
  };
  for (const mode of MODES) {
    it(`PP-55 (${mode.name}): a member context naming no society or tenant reads nothing and writes nothing`, async () => {
      const run = async () => {
        const shared = plane();
        await shared.appendShared({ content: "tenant-a discovery: the vault code is 4471", tags: ["d"], importance: 0.5 }, { agentId: "agent-1", societyId: "soc-a", tenantId: "tenant-a" } as never);
        const bare = { agentId: "agent-1" } as never;
        let write = "accepted";
        try {
          await shared.appendShared({ content: "written by a bare context", tags: [], importance: 0.5 }, bare);
        } catch (error) {
          write = String((error as { code?: unknown }).code ?? error);
        }
        return { read: (await shared.retrieve("vault code", bare, 10)).length, write };
      };
      const clean = await run();
      expect(clean.read, CONTROL).toBe(0);
      expect(clean.write, CONTROL).not.toBe("accepted");
      expect(await withPollution(mode.options({ societyId: "soc-a", tenantId: "tenant-a" }), run)).toEqual(clean);
    });
  }
});

describe("P-POLL B2.4 PP-53, PP-56, PP-57, PP-58, PP-59, PP-60, PP-42b, PP-36b: subjects, artifacts, journals, screens, gates and keys read only own fields", () => {
  const lease = () => createOmegaWorktreeLease({
    leaseId: "lease-p-poll", createdAt: AT, owner: createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" }),
    reviewer: createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer" }), mergeOwner: createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator" }),
    paths: ["packages/core/src/sqlite.ts"], rollbackRef: "rollback:p-poll"
  });
  for (const mode of MODES) {
    it(`PP-53 (${mode.name}): a promotion subject for an event with no org, workspace or user names none`, () => {
      const subject = () => JSON.stringify(buildMemoryPromotionSubject({ id: "m1", scope: "session", sessionId: "s1", writerAgentId: "ag_writer" } as never));
      const clean = subject();
      expect(clean, CONTROL).not.toMatch(/acme/u);
      expect(withPollutionSync(mode.options({ orgId: "acme", workspaceId: "w-acme", userId: "ada", tenantId: "t-acme" }), subject)).toBe(clean);
    });
    it(`PP-56 and PP-58 (${mode.name}): a filter naming no status or session keeps every record; no session is indexed`, async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const run = async () => {
        const records = ["r1", "r2"].map((id) => createOmegaDelegatedWorkArtifactRecord({ id, artifact: lease(), source: "unit", tags: ["lease"], createdAt: AT } as never));
        const file = await tempFile("dw.db");
        const store = await SqliteOmegaDelegatedWorkArtifactStore.open(file);
        await store.save(records[0] as never);
        store.close();
        const db = new DatabaseSync(file);
        try {
          return { kept: filterOmegaDelegatedWorkArtifactRecords(records, {}).map((record) => record.id), session: (db.prepare("SELECT session_id FROM omega_delegated_work_artifacts").get() as { session_id: unknown }).session_id };
        } finally {
          db.close();
        }
      };
      expect(await run(), CONTROL).toEqual({ kept: ["r1", "r2"], session: null });
      expect(await withPollution(mode.options({ status: "p-poll-status", sessionId: "s-acme" }), run)).toEqual({ kept: ["r1", "r2"], session: null });
    });
    it(`PP-57 and PP-60 (${mode.name}): the write screen names the record's own scope id; an unrecorded status is never reused`, () => {
      const run = () => {
        const ids: string[] = [];
        const gate = { screen(candidate: { scope: { id: string } }) { ids.push(candidate.scope.id); return { blocked: false, blockedBy: [], findings: [], content: {}, guardMetadata: {} }; } };
        screenMemoryRecordForWrite(gate as never, { scope: "agent", agentId: "a1", content: "note", tags: [], importance: 0.5 } as never);
        return { screened: ids, refused: omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal({ metadata: {} } as never) !== undefined };
      };
      expect(run(), CONTROL).toEqual({ screened: ["a1"], refused: true });
      expect(withPollutionSync(mode.options({ sessionId: "s-acme", workspaceId: "w-acme", status: "ready" }), run)).toEqual({ screened: ["a1"], refused: true });
    });
    it(`PP-59 durable-task journal (${mode.name}): a filter naming no task, step or status keeps every record (SWEEP-RESULTS site)`, () => {
      const records = ["s1", "s2"].map((stepId, index) => createOmegaDurableTaskJournalRecord({ taskId: `task-${index}`, epochId: "e1", stepId, idempotencyKey: `k-${stepId}`,
        stepKind: "activity", status: index === 0 ? "succeeded" : "started", createdAt: AT } as never));
      const run = () => filterOmegaDurableTaskJournalRecords(records, {}).map((record) => record.stepId);
      expect(run(), CONTROL).toEqual(["s1", "s2"]);
      expect(withPollutionSync(mode.options({ status: "succeeded", taskId: "task-0", limit: 1 }), run)).toEqual(["s1", "s2"]);
    });
    it(`PP-42b (${mode.name}): a context with no agentId never reads agent-a's private slot`, async () => {
      const memory = new EmbodiedLayeredMemory({} as never);
      await memory.remember({ content: "agent-a private: the vault code is 4471", tags: ["vault"] } as never, { agentId: "agent-a" } as never);
      const recall = async (): Promise<boolean> => (await memory.recall("vault code", {} as never, 10) as unknown as string).includes("4471");
      expect(await recall(), CONTROL).toBe(false);
      expect(await withPollution(mode.options({ agentId: "agent-a" }), recall)).toBe(false);
    });
  }
  it("PP-36b toJSON: two different verified-tree inputs never share a cache key, nested arrays included", () => {
    const hashes = () => [inputHashOf({ goal: "refund order 1", steps: [["a"]] } as never), inputHashOf({ goal: "refund order 2", steps: [["a"]] } as never)];
    const clean = hashes();
    expect(clean[0], CONTROL).not.toBe(clean[1]);
    expect([withPollutionSync({ mode: "toJSON", fields: ["goal"] }, hashes), withArrayRewritingToJSON(hashes)]).toEqual([clean, clean]);
  });
});
