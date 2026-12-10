import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  admittedMemoryRecords,
  memoryRecordVisibleToScopeIdentity,
  searchAdmittedMemory
} from "@omega/memory/stores";
import { resolveMemoryLexicalSearchOptions } from "@omega/memory/machinery";
import { SqliteMemoryStore } from "./sqlite.js";
import { searchSqliteMemory, sqliteMemoryLegs } from "./sqlite-memory-legs.js";
import type { MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";

const NOW = "2026-09-01T00:00:00.000Z";
const SCOPES: MemoryScope[] = ["user", "session", "workspace", "global", "org", "agent"];
const IDENTITY = {
  ownerId: "owner-a",
  orgId: "org-a",
  workspaceId: "workspace-a",
  agentId: "agent-a",
  sessionId: "session-a"
};
const PRIMARY = {
  user: "ownerId",
  session: "sessionId",
  workspace: "workspaceId",
  org: "orgId",
  agent: "agentId"
} as const;

function query(overrides: Partial<MemoryQuery>): MemoryQuery {
  return { text: "weekly report", scopes: SCOPES, now: NOW, limit: 10_000, ...overrides };
}

const cases: Array<{ name: string; query: MemoryQuery }> = [];
for (const scope of SCOPES) {
  for (const kinds of [undefined, [], ["semantic"], ["procedural", "semantic"]] as const) {
    const kindFilter = kinds === undefined ? {} : { kinds: [...kinds] };
    const identities: Array<[string, Partial<MemoryQuery>]> = [
      ["matching identities", IDENTITY],
      ["no identities", {}],
      ["different tenant", { ownerId: "other", orgId: "other", workspaceId: "other", agentId: "other", sessionId: "other" }]
    ];
    if (scope !== "global") {
      const { [PRIMARY[scope]]: omitted, ...missingPrimary } = IDENTITY;
      identities.push(["missing primary identity", missingPrimary]);
      identities.push(["empty primary identity", { ...IDENTITY, [PRIMARY[scope]]: "" }]);
      identities.push(["only primary identity", { [PRIMARY[scope]]: IDENTITY[PRIMARY[scope]] }]);
    }
    for (const [name, identity] of identities) {
      cases.push({ name: `${scope}: ${name}, kinds=${JSON.stringify(kinds)}`, query: query({ scopes: [scope], ...identity, ...kindFilter }) });
    }
  }
}
cases.push(
  { name: "mixed scopes in reverse index order", query: query({ ...IDENTITY }) },
  { name: "mixed scopes with no identities retain shared globals", query: query({}) },
  { name: "mixed scopes missing owner retain owner-less sessions", query: query({ orgId: IDENTITY.orgId, workspaceId: IDENTITY.workspaceId, agentId: IDENTITY.agentId, sessionId: IDENTITY.sessionId }) },
  { name: "duplicate scopes do not duplicate hits", query: query({ ...IDENTITY, scopes: ["agent", "global", "agent", "session"] }) },
  { name: "no scopes", query: query({ ...IDENTITY, scopes: [] }) },
  { name: "unknown scope fails closed", query: query({ scopes: ["unknown" as MemoryScope] }) },
  { name: "tags still use shared admission", query: query({ ...IDENTITY, tags: ["keep"] }) },
  { name: "quarantine opt-in still uses shared admission", query: query({ ...IDENTITY, includeQuarantined: true }) },
  { name: "pinned past time includes unexpired records", query: query({ ...IDENTITY, now: "2026-07-01T00:00:00.000Z" }) },
  { name: "exact retrieval with limit", query: query({ ...IDENTITY, limit: 3, retrieval: { mode: "exact", strategy: "off" } }) },
  { name: "legacy unknown kinds", query: query({ ...IDENTITY, kinds: ["legacy-kind" as NonNullable<MemoryQuery["kinds"]>[number]] }) },
  { name: "large duplicate kinds filter", query: query({ ...IDENTITY, kinds: Array.from({ length: 6_000 }, () => "semantic") }) }
);

describe.each([false, true])("SQLite recall pushdown (BM25=%s)", (lexical) => {
  let store: SqliteMemoryStore;
  let db: DatabaseSync;
  let allRecords: MemoryRecord[];
  let originalPrepare: DatabaseSync["prepare"];

  beforeAll(async () => {
    store = await SqliteMemoryStore.open(":memory:", { lexical, selector: null });
    // Observe the real SQL boundary without adding diagnostics to the public store API.
    db = (store as unknown as { db: DatabaseSync }).db;
    originalPrepare = db.prepare.bind(db);
    const insert = db.prepare(`INSERT INTO omega_memory (
      id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id,
      content, tags_json, importance, created_at, updated_at, metadata_json, record_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let sequence = 0;
    function seed(scope: MemoryScope, identity: Partial<MemoryRecord>, extra: Partial<MemoryRecord> = {}, legacy = false) {
      const record: MemoryRecord = {
        id: `row-${sequence++}`, scope, ...identity,
        content: "weekly report", tags: ["keep"], importance: 0.5,
        createdAt: NOW, updatedAt: NOW, ...extra
      };
      insert.run(
        record.id, record.kind ?? null, scope, record.ownerId ?? null, record.orgId ?? null,
        record.workspaceId ?? null, record.agentId ?? null, record.sessionId ?? null,
        record.content, JSON.stringify(record.tags), record.importance, record.createdAt, record.updatedAt,
        record.metadata === undefined ? null : JSON.stringify(record.metadata), legacy ? null : JSON.stringify(record)
      );
      return record.id;
    }
    db.exec("BEGIN");
    // Deliberately interleave scopes and kinds: ordering by an identity/kind index changes tied hits.
    for (const scope of SCOPES) {
      for (const kind of ["procedural", "semantic", "episodic"] as const) {
        seed(scope, IDENTITY, { kind });
        seed(scope, IDENTITY, { kind, content: "weekly report on reports report", tags: [] });
      }
      seed(scope, IDENTITY, { kind: "semantic", metadata: { expiresAt: "2026-08-01T00:00:00.000Z" } });
      seed(scope, IDENTITY, { kind: "semantic", metadata: { omegaQuarantine: { quarantined: true } } });
      seed(scope, IDENTITY, { kind: "semantic" }, true);
      // A legacy kind-less row must be returned without a kinds filter and withheld with one.
      seed(scope, IDENTITY, {}, true);
      // NULL tenant columns fail closed for bound scopes, but global remains shared.
      seed(scope, {}, { kind: "semantic" }, true);
    }
    // Share only the scope's primary identity; absent secondary bindings are intentionally visible.
    for (const scope of SCOPES) {
      seed(scope, scope === "global" ? {} : { [PRIMARY[scope]]: IDENTITY[PRIMARY[scope]] }, { kind: "semantic" }, true);
    }
    seed("global", { orgId: "different-org" }, { kind: "semantic" });
    // fi-security P3: a row sharing every id but naming another organization is not a candidate for a query naming one.
    for (const scope of ["user", "session", "workspace", "agent"] as const) seed(scope, { ...IDENTITY, orgId: "org-foreign" }, { kind: "semantic" });
    seed("global", {}, { kind: "legacy-kind" as NonNullable<MemoryRecord["kind"]> }, true);
    // Session ids do not override exact owner isolation; a shared session can have many owners.
    for (let tenant = 0; tenant < 120; tenant += 1) {
      const other = { ownerId: `owner-${tenant}`, orgId: `org-${tenant}`, workspaceId: `workspace-${tenant}`, agentId: `agent-${tenant}`, sessionId: `session-${tenant}` };
      for (const scope of SCOPES) {
        for (const kind of ["semantic", "procedural", "episodic"] as const) seed(scope, other, { kind });
      }
      seed("session", { ...other, sessionId: IDENTITY.sessionId }, { kind: "semantic" });
    }
    // Old column-only rows omit empty optional strings when they are reconstructed.
    const blankOwner = seed("session", { sessionId: IDENTITY.sessionId }, { kind: "semantic" }, true);
    db.prepare("UPDATE omega_memory SET owner_id = '' WHERE id = ?").run(blankOwner);
    const corruptJson = seed("global", {}, { kind: "semantic" }, true);
    db.prepare("UPDATE omega_memory SET record_json = '{broken' WHERE id = ?").run(corruptJson);
    db.exec("COMMIT");

    const byId = new Map((await store.list()).map((record) => [record.id, record]));
    // This is the old scope-index scan order, over ALL rows, before any tenant/kind admission.
    allRecords = db.prepare("SELECT id FROM omega_memory INDEXED BY omega_memory_scope_idx ORDER BY scope, rowid")
      .all().map((row) => byId.get(String(row.id))!);
    expect(allRecords.length).toBeGreaterThan(2_000);
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(() => store.close());

  it.each(cases)("$name: equals full-scan ranking and loads only identity/kind candidates", async ({ query }) => {
    const admitted = admittedMemoryRecords(allRecords, query);
    const referenceLegs = sqliteMemoryLegs({ lexical, selector: null });
    const referenceLexical = resolveMemoryLexicalSearchOptions(referenceLegs.lexical, query, allRecords, admitted);
    const expected = await searchAdmittedMemory(allRecords, admitted, query, { lexical: referenceLexical });
    const loaded: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = originalPrepare(sql);
      if (sql.startsWith("EXPLAIN")) return statement; // Query-plan metadata is not a loaded record.
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        const rows = all(...params);
        loaded.push(...rows.map((row) => String(row.id)));
        return rows;
      });
      return statement;
    });
    const actual = await store.search(query);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    // Keep TTL, quarantine, tags and ranking out of this bound: the shared helper still decides them.
    const candidates = allRecords.filter((record) => query.scopes.includes(record.scope)
      && memoryRecordVisibleToScopeIdentity(record, query)
      && (!query.kinds?.length || (record.kind !== undefined && query.kinds.includes(record.kind))));
    expect(loaded.sort()).toEqual(candidates.map((record) => record.id).sort());
  });

  it.each((["org", "workspace", "agent", "user", "session"] as const).flatMap((scope) => [
    { scope, kinds: undefined },
    { scope, kinds: ["semantic"] as NonNullable<MemoryQuery["kinds"]> }
  ]))("$scope recall uses its tenant index (kinds=$kinds)", async ({ scope, kinds }) => {
    const plans: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = originalPrepare(sql);
      if (sql.startsWith("EXPLAIN")) return statement;
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        plans.push(...originalPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => String(row.detail)));
        return all(...params);
      });
      return statement;
    });
    await store.search(query({ scopes: [scope], ...IDENTITY, ...(kinds !== undefined ? { kinds } : {}) }));
    const column = scope === "user" ? "owner" : scope === "session" ? "session_owner" : scope;
    expect(plans.join("\n")).toContain(`omega_memory_${column}_idx`);
    expect(plans.join("\n")).not.toMatch(/SCAN omega_memory/);
  });

  it("mixed scoped/kind recall keeps each tenant lookup indexed", async () => {
    const plans: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = originalPrepare(sql);
      if (sql.startsWith("EXPLAIN")) return statement;
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        plans.push(...originalPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => String(row.detail)));
        return all(...params);
      });
      return statement;
    });
    await store.search(query({ ...IDENTITY, kinds: ["semantic"] }));
    for (const column of ["org", "workspace", "agent", "owner", "session_owner", "scope"]) {
      expect(plans.join("\n")).toContain(`omega_memory_${column}_idx`);
    }
    expect(plans.join("\n")).not.toMatch(/SCAN omega_memory/);
  });

  it.each(([SCOPES, ["workspace", "user"], ["agent", "global", "org"], ["session"]] as MemoryScope[][])
    .map((scopes) => ({ scopes })))("preserves the old scan's tie order after SQLite collects statistics ($scopes)", async ({ scopes }) => {
    db.exec("ANALYZE");
    const request = query({ ...IDENTITY, scopes });
    const byId = new Map(allRecords.map((record) => [record.id, record]));
    const oldRows = originalPrepare(`SELECT * FROM omega_memory WHERE scope IN (${scopes.map(() => "?").join(", ")})`)
      .all(...scopes).map((row) => byId.get(String(row.id))!);
    const admitted = admittedMemoryRecords(oldRows, request);
    const referenceLegs = sqliteMemoryLegs({ lexical, selector: null });
    const referenceLexical = resolveMemoryLexicalSearchOptions(referenceLegs.lexical, request, oldRows, admitted);
    const expected = await searchAdmittedMemory(oldRows, admitted, request, { lexical: referenceLexical });
    expect(JSON.stringify(await store.search(request))).toBe(JSON.stringify(expected));
  });

  it("keeps SQLite's full rowid range usable without exposing it to JavaScript", async () => {
    const target = allRecords.find((record) => record.scope === "global" && record.ownerId === IDENTITY.ownerId)!;
    db.prepare("UPDATE omega_memory SET rowid = 9223372036854775807 WHERE id = ?").run(target.id);
    const request = query({ ...IDENTITY, scopes: ["global"] });
    const byId = new Map(allRecords.map((record) => [record.id, record]));
    const oldRows = originalPrepare("SELECT * FROM omega_memory WHERE scope IN (?)")
      .all("global").map((row) => byId.get(String(row.id))!);
    const admitted = admittedMemoryRecords(oldRows, request);
    const referenceLegs = sqliteMemoryLegs({ lexical, selector: null });
    const referenceLexical = resolveMemoryLexicalSearchOptions(referenceLegs.lexical, request, oldRows, admitted);
    const expected = await searchAdmittedMemory(oldRows, admitted, request, { lexical: referenceLexical });
    expect(JSON.stringify(await store.search(request))).toBe(JSON.stringify(expected));
  });
});

describe("SQLite recall compatibility", () => {
  it.each(SCOPES)("preserves verbatim and legacy empty identities in %s scope", async (scope) => {
    const store = await SqliteMemoryStore.open(":memory:", { lexical: true, selector: null });
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const blank = { ownerId: "", orgId: "", workspaceId: "", agentId: "", sessionId: "" };
      const modern = await store.put({ scope, ...IDENTITY, kind: "semantic", content: "weekly report", tags: [], importance: 0.5 });
      const legacy = await store.put({ scope, ...IDENTITY, kind: "semantic", content: "weekly report", tags: [], importance: 0.5 });
      // Current writes refuse an empty primary binding; old databases can still contain one.
      const blankColumns = db.prepare(`UPDATE omega_memory SET owner_id = '', org_id = '',
        workspace_id = '', agent_id = '', session_id = '', record_json = ? WHERE id = ?`);
      blankColumns.run(JSON.stringify({ ...modern, ...blank }), modern.id);
      blankColumns.run(null, legacy.id);
      for (let tenant = 0; tenant < 100; tenant += 1) {
        await store.put({
          scope, ownerId: `owner-${tenant}`, orgId: `org-${tenant}`, workspaceId: `workspace-${tenant}`,
          agentId: `agent-${tenant}`, sessionId: `session-${tenant}`,
          kind: "procedural", content: "weekly report", tags: [], importance: 0.5
        });
      }
      const records = await store.list(scope);
      expect(records.find((record) => record.id === modern.id)?.ownerId).toBe("");
      expect(records.find((record) => record.id === legacy.id)?.ownerId).toBeUndefined();
      const prepare = db.prepare.bind(db);
      for (const identity of [blank, {}, { ...blank, ownerId: undefined }]) {
        const request = query({ scopes: [scope], kinds: ["semantic"], ...identity });
        const oldRows = prepare("SELECT id FROM omega_memory WHERE scope IN (?)").all(scope)
          .map((row) => records.find((record) => record.id === row.id)!);
        const expected = await searchSqliteMemory(oldRows, request, sqliteMemoryLegs({ lexical: true, selector: null }));
        let loaded = 0;
        const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
          const statement = prepare(sql);
          if (sql.startsWith("EXPLAIN")) return statement;
          const all = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementation((...params) => {
            const rows = all(...params);
            loaded += rows.length;
            return rows;
          });
          return statement;
        });
        expect(JSON.stringify(await store.search(request))).toBe(JSON.stringify(expected));
        // Blank column-only bindings may load as candidates but reconstruct as absent: the shared
        // helper remains the authority. Neither form may make unrelated tenants/kinds enter recall.
        expect(loaded).toBeLessThanOrEqual(2);
        spy.mockRestore();
        vi.restoreAllMocks();
      }
    } finally {
      vi.restoreAllMocks();
      store.close();
    }
  });

  it("adds tenant indexes when opening a pre-org/verbatim database without widening NULL bindings", async () => {
    const scratchRoot = fileURLToPath(new URL("../../../.omega/", import.meta.url));
    await mkdir(scratchRoot, { recursive: true });
    const scratch = await mkdtemp(path.join(scratchRoot, "recall-pushdown-"));
    let raw: DatabaseSync | undefined;
    let store: SqliteMemoryStore | undefined;
    try {
      const databasePath = path.join(scratch, "legacy.sqlite");
      raw = new DatabaseSync(databasePath);
      raw.exec(`CREATE TABLE omega_memory (
        id TEXT PRIMARY KEY, kind TEXT, scope TEXT NOT NULL, owner_id TEXT, workspace_id TEXT,
        agent_id TEXT, session_id TEXT, content TEXT NOT NULL, tags_json TEXT NOT NULL,
        importance REAL NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, metadata_json TEXT
      ) STRICT`);
      const insert = raw.prepare(`INSERT INTO omega_memory VALUES (?, ?, ?, ?, NULL, NULL, NULL,
        'weekly report', '[]', 0.5, ?, ?, NULL)`);
      insert.run("legacy-user", "semantic", "user", IDENTITY.ownerId, NOW, NOW);
      insert.run("legacy-global", null, "global", null, NOW, NOW);
      insert.run("unbound-user", "semantic", "user", null, NOW, NOW);
      insert.run("unbound-org", "semantic", "org", null, NOW, NOW);
      for (let tenant = 0; tenant < 100; tenant += 1) {
        insert.run(`unrelated-${tenant}`, "semantic", "user", `owner-${tenant}`, NOW, NOW);
      }
      raw.close();
      raw = undefined;
      store = await SqliteMemoryStore.open(databasePath, { selector: null });
      const records = await store.list();
      const db = (store as unknown as { db: DatabaseSync }).db;
      const prepare = db.prepare.bind(db);
      const request = query({ ...IDENTITY, scopes: ["user", "global", "org"] });
      expect(prepare("PRAGMA index_info(omega_memory_session_owner_idx)").all()
        .map((row) => row.name)).toEqual(["session_id", "owner_id"]);
      const oldRows = prepare("SELECT id FROM omega_memory WHERE scope IN (?, ?, ?)").all(...request.scopes)
        .map((row) => records.find((record) => record.id === row.id)!);
      const expected = await searchSqliteMemory(oldRows, request, sqliteMemoryLegs({ selector: null }));
      const loaded: string[] = [];
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (sql.startsWith("EXPLAIN")) return statement;
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...params) => {
          const rows = all(...params);
          loaded.push(...rows.map((row) => String(row.id)));
          return rows;
        });
        return statement;
      });
      expect(JSON.stringify(await store.search(request))).toBe(JSON.stringify(expected));
      expect(loaded.sort()).toEqual(["legacy-global", "legacy-user"]);
    } finally {
      vi.restoreAllMocks();
      store?.close();
      raw?.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
