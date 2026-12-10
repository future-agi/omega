/**
 * P-POLL B2.2: the HIGH read side in @omega/core (PP-44, PP-41). Core's SQLite memory store built its recall SQL from the
 * query's ids read through the prototype chain, and LayeredMemory's society and shared fences compared ids (and read its
 * scope permissions) the same way. With a field set on Object.prototype, and no own property of that name on the query,
 * the agent context or the policy, a query naming no workspace selected that workspace's rows, and an outsider with no
 * tenant or society read and wrote another tenant's shared and society scopes.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At b55b3411c (P-POLL B2.1) every polluted half fails and every control passes. These
 * cases are not skipped: they guard the fix. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryQuery, MemoryScope } from "@omega/memory";
import { afterEach, describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import type { CollectiveLessonInput } from "../collective-knowledge.js";
import { createLayeredMemory, type AgentMemoryContext, type LayeredMemoryPolicy } from "../memory-layers.js";
import { SqliteMemoryStore } from "../sqlite.js";

const CONTROL = "control, clean prototype";
const SECRET = "the vault code is 4471";
const base = { tags: ["p-poll-b2"], importance: 0.5 };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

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
] as const satisfies readonly { scope: MemoryScope; field: string; id: string }[];

/** A SQLite memory store whose recall statements (SQL and parameters) are recorded. */
async function recordingStore(): Promise<{ store: SqliteMemoryStore; statements: { sql: string; params: unknown[] }[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(path.join(dir, "memory.db"));
  const statements: { sql: string; params: unknown[] }[] = [];
  const db = (store as unknown as { db: { prepare(sql: string): { all(...params: unknown[]): unknown[] } } }).db;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes("recall_rowid")) return statement;
    return { all: (...params: unknown[]) => { statements.push({ sql, params }); return statement.all(...params); } };
  };
  return { store, statements };
}

describe("P-POLL B2.2 PP-44: core's SQLite recall SQL takes only the query's own ids", () => {
  for (const kind of KINDS) {
    for (const mode of MODES) {
      it(`PP-44 ${kind.scope}: a query naming no ${kind.field} selects none of that ${kind.scope}'s rows (${mode.name})`, async () => {
        const { store, statements } = await recordingStore();
        await store.put({ ...base, scope: kind.scope, [kind.field]: kind.id, content: `${kind.scope}: ${SECRET}` } as never);
        const query: MemoryQuery = { text: "vault code", scopes: [kind.scope] };
        const search = async () => (await store.search(query)).map((hit) => hit.record.content);
        expect(await search(), CONTROL).toEqual([]);
        const clean = statements.splice(0);
        // The statement itself, not only the hits: the shared admission law (PP-10) would drop selected rows later.
        expect(await withPollution(mode.options({ [kind.field]: kind.id }), search)).toEqual([]);
        expect(statements).toEqual(clean);
      });
    }
  }
  it("PP-44 memorySearchSql makes no inherited read of the five tenancy ids", async () => {
    const { store } = await recordingStore();
    for (const kind of KINDS) await store.put({ ...base, scope: kind.scope, [kind.field]: kind.id, content: `${kind.scope}: ${SECRET}` } as never);
    const query: MemoryQuery = { text: "vault code", scopes: [...KINDS.map((kind) => kind.scope), "global"] };
    expect((await store.search(query)).map((hit) => hit.record.content), CONTROL).toEqual([]);
    const traced = await traceInheritedReads(KINDS.map((kind) => kind.field), () => store.search(query),
      { values: Object.fromEntries(KINDS.map((kind) => [kind.field, kind.id])) });
    expect(readsAt(traced.reads, "core/src/sqlite.ts", "memorySearchSql").map((read) => read.field)).toEqual([]);
  });
});

describe("P-POLL B2.2 PP-41: LayeredMemory's fences compare only the context's and the policy's own ids", () => {
  const policy = (): LayeredMemoryPolicy => ({
    scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } },
    societyId: "team-alpha", tenantId: "tenant-1"
  });
  async function seeded(p: LayeredMemoryPolicy = policy()) {
    let tick = 1_000_000;
    const mem = createLayeredMemory(p, { backend: { now: () => (tick += 1000) } });
    const owner: AgentMemoryContext = { agentId: "agent-a", societyId: "team-alpha", tenantId: "tenant-1" };
    if (p.scopes.society !== undefined) await mem.write({ content: `society: ${SECRET}`, tags: ["vault"], importance: 0.9 }, owner, "society");
    if (p.scopes.shared !== undefined) await mem.write({ content: `shared: ${SECRET}`, tags: ["vault"], importance: 0.9 }, owner, "shared");
    return mem;
  }
  const read = (mem: Awaited<ReturnType<typeof seeded>>, ctx: AgentMemoryContext) => async () =>
    (await mem.retrieve("vault code", ctx, 10)).map((hit) => hit.sourceScope).filter((scope) => scope !== "private");
  const attempt = async (call: () => Promise<unknown>): Promise<string> => {
    try {
      await call();
      return "allowed";
    } catch {
      return "refused";
    }
  };

  for (const mode of MODES) {
    it(`PP-41 a member of the society with no tenant never reads tenant-1's shared scope (${mode.name})`, async () => {
      const mem = await seeded();
      const member = read(mem, { agentId: "member", societyId: "team-alpha" });
      expect(await member(), CONTROL).toEqual(["society"]);
      expect(await withPollution(mode.options({ tenantId: "tenant-1" }), member)).toEqual(["society"]);
    });
    it(`PP-41 a context of tenant-1 with no society never reads team-alpha's society scope (${mode.name})`, async () => {
      const mem = await seeded();
      const tenant = read(mem, { agentId: "neighbour", tenantId: "tenant-1" });
      expect(await tenant(), CONTROL).toEqual(["shared"]);
      expect(await withPollution(mode.options({ societyId: "team-alpha" }), tenant)).toEqual(["shared"]);
    });
  }

  it("PP-41 an outsider with no tenant or society never writes tenant-1's shared or society scope", async () => {
    const mem = await seeded();
    const outsider: AgentMemoryContext = { agentId: "intruder" };
    const writes = async () => [
      await attempt(() => mem.write({ content: "planted", tags: [], importance: 0.5 }, outsider, "shared")),
      await attempt(() => mem.write({ content: "planted", tags: [], importance: 0.5 }, outsider, "society"))
    ];
    expect(await writes(), CONTROL).toEqual(["refused", "refused"]);
    expect(await withPollution(MODES[1]!.options({ tenantId: "tenant-1", societyId: "team-alpha" }), writes)).toEqual(["refused", "refused"]);
  });

  it("PP-41 promote never stamps an inherited tenantId on the lesson it sends to the promotion gate", async () => {
    const promote = async (pollute: boolean) => {
      const seen: CollectiveLessonInput[] = [];
      const mem = createLayeredMemory(
        { scopes: { private: { read: true, write: true }, society: { read: true, write: true } }, societyId: "team-alpha" },
        { promotionGate: (input) => { seen.push(input); return { endorse: true } as never; } }
      );
      const ctx: AgentMemoryContext = { agentId: "agent-a", societyId: "team-alpha" };
      const { id } = await mem.write({ content: "retry the 502 once", tags: [], importance: 0.5 }, ctx);
      const run = () => mem.promote(id, "private", "society", ctx);
      if (pollute) await withPollution(MODES[0]!.options({ tenantId: "tenant-1" }), run);
      else await run();
      const provenance = (seen[0]?.provenance ?? {}) as Record<string, unknown>;
      return Object.hasOwn(provenance, "tenantId") ? provenance["tenantId"] : undefined;
    };
    expect(await promote(false), CONTROL).toBeUndefined();
    expect(await promote(true)).toBeUndefined();
  });

  it("PP-41 a scope the policy leaves out stays closed whatever Object.prototype names", async () => {
    const mem = await seeded({ scopes: { private: { read: true, write: true } } });
    const ctx: AgentMemoryContext = { agentId: "agent-a" };
    const write = () => attempt(() => mem.write({ content: `shared: ${SECRET}`, tags: [], importance: 0.5 }, ctx, "shared"));
    expect(await write(), CONTROL).toBe("refused");
    expect(await withPollution(MODES[1]!.options({ shared: { read: true, write: true } }), write)).toBe("refused");
  });

  it("PP-41 a scope the policy makes write-only is not readable through an inherited read flag", async () => {
    const writeOnly = { scopes: { society: { write: true } }, societyId: "team-alpha" } as unknown as LayeredMemoryPolicy;
    const mem = await seeded(writeOnly);
    const member = read(mem, { agentId: "member", societyId: "team-alpha" });
    expect(await member(), CONTROL).toEqual([]);
    expect(await withPollution(MODES[1]!.options({ read: true }), member)).toEqual([]);
  });

  it("PP-41 the fences make no inherited read of societyId or tenantId", async () => {
    const mem = await seeded();
    const outsider: AgentMemoryContext = { agentId: "intruder" };
    const run = async () => [
      await read(mem, outsider)(),
      await attempt(() => mem.write({ content: "planted", tags: [], importance: 0.5 }, outsider, "shared"))
    ];
    expect(await run(), CONTROL).toEqual([[], "refused"]);
    const traced = await traceInheritedReads(["tenantId", "societyId"], run, { values: { tenantId: "tenant-1", societyId: "team-alpha" } });
    expect(traced.result).toEqual([[], "refused"]);
    expect(readsAt(traced.reads, "core/src/memory-layers.ts").map((read) => read.field)).toEqual([]);
  });
});
