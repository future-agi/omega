// SOURCE_ONLY_UNRUN: upgrade an actual old-shape SQLite file, not a fresh store masquerading as one.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildStudioRunNotice } from "@omega/studio-protocol";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite, type SqliteConnection, type SqliteValue } from "./sqlite.js";
import * as sqlite from "./sqlite.js";

// Verbatim table DDL from ad75cd13896815aa8acf0413db79aaf0878e45e7:packages/studio/src/store/dev-store.ts:159-176.
const OLD_NOTICE_DDL = `
      CREATE TABLE IF NOT EXISTS studio_run_notices (
        notice_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        environment TEXT NOT NULL,
        body TEXT NOT NULL,
        state TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        next_try_at TEXT NOT NULL,
        last_status INTEGER,
        last_code TEXT,
        event_id TEXT,
        webhook_status TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        UNIQUE (run_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS studio_run_notices_due ON studio_run_notices (state, environment, next_try_at);
`;
const OLD_COLUMNS = [
  "notice_id", "run_id", "attempt", "environment", "body", "state", "tries", "next_try_at", "last_status",
  "last_code", "event_id", "webhook_status", "created_at", "settled_at"
] as const;
type LegacyRow = Record<(typeof OLD_COLUMNS)[number], SqliteValue>;

function legacyBody(noticeId: string, runId: string): string {
  // Deliberately retain valid JSON whitespace and non-ASCII bytes; migration is a copy, not reserialization.
  return JSON.stringify(buildStudioRunNotice({
    noticeId, runId, threadId: "thread_legacy", workflowId: "flow", revision: 3, environment: "production",
    status: "succeeded", attempt: 2, trigger: { kind: "api", cronId: null }, createdAt: "2026-10-13T00:00:00.000Z",
    startedAt: "2026-10-13T00:00:00.100Z", endedAt: "2026-10-13T00:00:05.000Z", supersteps: 2,
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736", webhook: "whep_01M5FFQV9R5CY4TQKFE20S58XM",
    webhookContext: { text: "café", escaped: "line one\nline two" }
  }), null, 2) + "\n";
}

// Every optional column is populated too: migration must preserve stored delivery metadata, not repair it.
const LEGACY_ROWS: readonly LegacyRow[] = [
  {
    notice_id: "01928a00-0000-7000-8000-000000000001", run_id: "legacy-pending", attempt: 2, environment: "production",
    body: legacyBody("01928a00-0000-7000-8000-000000000001", "legacy-pending"), state: "pending", tries: 7,
    next_try_at: "2026-10-13T00:01:00.000Z", last_status: 503, last_code: "http_503",
    event_id: "evt_legacy_pending", webhook_status: "targeted", created_at: "2026-10-13T00:00:05.000Z",
    settled_at: "2026-10-13T00:00:06.000Z"
  },
  {
    notice_id: "01928a00-0000-7000-8000-000000000002", run_id: "legacy-sent", attempt: 2, environment: "production",
    body: legacyBody("01928a00-0000-7000-8000-000000000002", "legacy-sent"), state: "sent", tries: 9,
    next_try_at: "2026-10-13T00:02:00.000Z", last_status: 202, last_code: "retained_legacy_code",
    event_id: "evt_legacy_sent", webhook_status: "targeted", created_at: "2026-10-13T00:00:07.000Z",
    settled_at: "2026-10-13T00:02:01.000Z"
  }
];
const stores: StudioDevStore[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-notice-upgrade-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

async function open(at: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location: at, runEvents: { environment: "production", revision: 3 } });
  stores.push(store);
  return store;
}

function insert(db: SqliteConnection, row: LegacyRow, kind?: "wait" | "end" | null): void {
  const values = OLD_COLUMNS.map((column) => row[column]);
  if (kind !== undefined) values.push(kind);
  db.prepare(`INSERT INTO studio_run_notices (${OLD_COLUMNS.join(", ")}${kind === undefined ? "" : ", kind"})
    VALUES (${OLD_COLUMNS.map(() => "?").join(", ")}${kind === undefined ? "" : ", ?"})`).run(...values);
}

function oldColumns(db: SqliteConnection): Record<string, unknown>[] {
  return db.prepare(`SELECT ${OLD_COLUMNS.join(", ")}, hex(CAST(body AS BLOB)) AS body_hex
    FROM studio_run_notices ORDER BY notice_id`).all();
}

function noticeSchema(db: SqliteConnection): Record<string, unknown>[] {
  return db.prepare("SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master WHERE tbl_name = 'studio_run_notices' ORDER BY type, name").all();
}

async function oldFile(): Promise<{ file: string; before: Record<string, unknown>[] }> {
  const file = await location();
  const db = await openStudioSqlite(file);
  try {
    db.exec(OLD_NOTICE_DDL);
    db.exec("CREATE TABLE studio_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    db.prepare("INSERT INTO studio_meta (key, value) VALUES ('schema_version', ?)").run("1");
    for (const row of LEGACY_ROWS) insert(db, row);
    expect(db.prepare("PRAGMA table_info(studio_run_notices)").all().map((column) => column.name)).toEqual([...OLD_COLUMNS]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name))
      .toEqual(["studio_meta", "studio_run_notices"]);
    return { file, before: oldColumns(db) };
  } finally {
    db.close();
  }
}

function waitRow(original: LegacyRow, noticeId: string): LegacyRow {
  const notice = JSON.parse(String(original.body));
  return {
    ...original, notice_id: noticeId, state: "pending", tries: 0,
    body: JSON.stringify({
      ...notice, protocol: "omega-run-callback/v1", notice_id: noticeId, event: "run.waiting",
      run: { ...notice.run, status: "waiting", error: null, output: null, checkpoint: null }
    })
  };
}

describe("notice table upgrade", () => {
  it("preserves every old pending and sent column byte-for-byte at schema version 1", async () => {
    const { file, before } = await oldFile();
    const store = await open(file);
    expect(oldColumns(store.sqlite)).toEqual(before);
    expect(before).toHaveLength(2);
    expect(store.sqlite.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
    for (const original of LEGACY_ROWS) {
      expect(store.notices.get(String(original.notice_id))).toMatchObject({
        noticeId: original.notice_id, runId: original.run_id, attempt: original.attempt, environment: original.environment,
        body: original.body, state: original.state, tries: original.tries, nextTryAt: original.next_try_at,
        lastStatus: original.last_status, lastCode: original.last_code, eventId: original.event_id,
        webhookStatus: original.webhook_status, createdAt: original.created_at, settledAt: original.settled_at
      });
    }
  });

  it("marks both migrated pending and sent rows as end notices", async () => {
    const { file, before } = await oldFile();
    const store = await open(file);
    for (const original of LEGACY_ROWS) {
      expect(store.notices.forRun(String(original.run_id))).toMatchObject([{ noticeId: original.notice_id, attempt: 2, kind: "end" }]);
    }
    expect(store.sqlite.prepare("SELECT kind FROM studio_run_notices ORDER BY notice_id").all())
      .toEqual([{ kind: "end" }, { kind: "end" }]);
    const columns = store.sqlite.prepare("PRAGMA table_info(studio_run_notices)").all();
    expect(columns.find((column) => column.name === "kind")).toMatchObject({ name: "kind", type: "TEXT", notnull: 1, dflt_value: "'end'" });
    const additional = { ...LEGACY_ROWS[0]!, notice_id: "upgraded-default-end", attempt: 3 };
    insert(store.sqlite, additional);
    expect(store.sqlite.prepare("SELECT kind FROM studio_run_notices WHERE notice_id = ?").get(additional.notice_id))
      .toEqual({ kind: "end" });
    expect(() => insert(store.sqlite, { ...additional, notice_id: "upgraded-null-kind", attempt: 4 }, null))
      .toThrow(/NOT NULL constraint failed/i);
    expect(oldColumns(store.sqlite).filter((row) => row.attempt === 2)).toEqual(before);
  });

  it("allows wait beside migrated end but rejects duplicate run-attempt-kind identities", async () => {
    const { file } = await oldFile();
    const store = await open(file);
    for (const [index, original] of LEGACY_ROWS.entries()) {
      const wait = waitRow(original, `01928a00-0000-7000-8000-00000000001${index}`);
      expect(() => insert(store.sqlite, wait, "wait")).not.toThrow();
      expect(() => insert(store.sqlite, { ...wait, notice_id: `duplicate-wait-${index}` }, "wait")).toThrow(/UNIQUE constraint failed/i);
      expect(() => insert(store.sqlite, { ...original, notice_id: `duplicate-end-${index}` }, "end")).toThrow(/UNIQUE constraint failed/i);
      expect(store.notices.forRun(String(original.run_id))).toMatchObject([{ attempt: 2, kind: "wait" }, { attempt: 2, kind: "end" }]);
    }
    expect(store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_run_notices").get()?.n).toBe(4);
  });

  it("retains the due index and its pending delivery lookup after opening an old file", async () => {
    const { file } = await oldFile();
    const store = await open(file);
    expect(store.sqlite.prepare("SELECT type, tbl_name FROM sqlite_master WHERE name = 'studio_run_notices_due'").get())
      .toEqual({ type: "index", tbl_name: "studio_run_notices" });
    expect(store.sqlite.prepare("PRAGMA index_info(studio_run_notices_due)").all().map((column) => column.name))
      .toEqual(["state", "environment", "next_try_at"]);
    expect(store.notices.due("2026-10-13T00:03:00.000Z", 10).map((row) => row.noticeId)).toEqual([LEGACY_ROWS[0]!.notice_id]);
  });

  it("rolls back the entire old-table rebuild when failure follows destructive SQL and index recreation", async () => {
    const { file, before } = await oldFile();
    const snapshot = (db: SqliteConnection) => ({
      schema: db.prepare("SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master ORDER BY type, name").all(),
      columns: db.prepare("PRAGMA table_info(studio_run_notices)").all(),
      dueIndex: db.prepare("PRAGMA index_info(studio_run_notices_due)").all(),
      schemaCookie: db.prepare("PRAGMA schema_version").get()
    });
    const original = await openStudioSqlite(file);
    let originalShape: ReturnType<typeof snapshot>;
    try { originalShape = snapshot(original); } finally { original.close(); }
    const realOpen = openStudioSqlite;
    const boundaries: string[] = [];
    const mutationsInTransaction: boolean[] = [];
    const failure = new Error("injected failure after notices rebuild and due index recreation");
    let destructive = false;
    let injected = false;
    let rebuiltRows: Record<string, unknown>[] | undefined;
    const spy = vi.spyOn(sqlite, "openStudioSqlite").mockImplementationOnce(async (at, timeoutMs) => {
      const db = await realOpen(at, timeoutMs);
      function execute<T>(sql: string, apply: () => T): T {
        for (const match of sql.matchAll(/(?:^|;)\s*(BEGIN|COMMIT|END|ROLLBACK)\b/gi)) {
          boundaries.push(match[1]!.toUpperCase());
        }
        if (/\b(?:CREATE|INSERT|DROP|ALTER)\b/i.test(sql) && /studio_run_notices/i.test(sql)) {
          mutationsInTransaction.push(boundaries.length === 1 && boundaries[0] === "BEGIN");
        }
        const result = apply();
        const dropsOld = /\bDROP\s+TABLE(?:\s+IF\s+EXISTS)?\s+["`\[]?studio_run_notices\b/i.test(sql);
        const renamesOld = /\bALTER\s+TABLE\s+["`\[]?studio_run_notices["`\]]?\s+RENAME\s+TO\b/i.test(sql);
        destructive ||= dropsOld || renamesOld;
        // Inspect the real connection after execution, including a whole multi-statement exec batch.
        // Fail only after copy/drop/rename/index work, but before the enclosing transaction can commit.
        if (!injected && destructive
          && db.prepare("PRAGMA table_info(studio_run_notices)").all().some((column) => column.name === "kind")
          && db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'studio_run_notices_due' AND tbl_name = 'studio_run_notices'").get()) {
          rebuiltRows = oldColumns(db);
          injected = true;
          throw failure;
        }
        return result;
      }
      return {
        exec: (sql) => execute(sql, () => db.exec(sql)),
        prepare: (sql) => {
          const statement = db.prepare(sql);
          return {
            run: (...params) => execute(sql, () => statement.run(...params)),
            get: (...params) => statement.get(...params),
            all: (...params) => statement.all(...params)
          };
        },
        close: () => db.close()
      } satisfies SqliteConnection;
    });
    try {
      await expect(open(file)).rejects.toThrow(failure);
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(rebuiltRows).toEqual(before);
    const reopened = await openStudioSqlite(file);
    try {
      // Full schema equality also rules out leftover temporary rebuild tables or indexes.
      expect(snapshot(reopened)).toEqual(originalShape);
      expect(oldColumns(reopened)).toEqual(before);
      expect(reopened.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
    } finally {
      reopened.close();
    }
    expect(mutationsInTransaction.length).toBeGreaterThan(0);
    expect(mutationsInTransaction.every(Boolean)).toBe(true);
    expect(boundaries).toEqual(["BEGIN", "ROLLBACK"]);
  });

  it("a second open leaves notice rows and schema SQL unchanged without another rebuild", async () => {
    const { file } = await oldFile();
    const first = await open(file);
    const rows = first.sqlite.prepare("SELECT * FROM studio_run_notices ORDER BY notice_id").all();
    const schema = noticeSchema(first.sqlite);
    const schemaCookie = first.sqlite.prepare("PRAGMA schema_version").get();
    first.close();
    const second = await open(file);
    expect(second.sqlite.prepare("SELECT * FROM studio_run_notices ORDER BY notice_id").all()).toEqual(rows);
    expect(rows).toHaveLength(2);
    expect(noticeSchema(second.sqlite)).toEqual(schema);
    // Equal SQL alone would miss an unnecessary drop/recreate with the very same DDL.
    expect(second.sqlite.prepare("PRAGMA schema_version").get()).toEqual(schemaCookie);
    expect(second.sqlite.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
  });

  it("a fresh store has non-null kind defaulting to end and per-kind uniqueness directly", async () => {
    const store = await open(await location());
    const columns = store.sqlite.prepare("PRAGMA table_info(studio_run_notices)").all();
    expect(columns.find((column) => column.name === "kind")).toMatchObject({ name: "kind", type: "TEXT", notnull: 1, dflt_value: "'end'" });
    const original = LEGACY_ROWS[0]!;
    insert(store.sqlite, original);
    expect(store.notices.forRun(String(original.run_id))).toMatchObject([{ kind: "end" }]);
    const wait = waitRow(original, "01928a00-0000-7000-8000-000000000020");
    expect(() => insert(store.sqlite, wait, "wait")).not.toThrow();
    expect(() => insert(store.sqlite, { ...wait, notice_id: "fresh-duplicate-wait" }, "wait")).toThrow(/UNIQUE constraint failed/i);
    expect(() => insert(store.sqlite, { ...original, notice_id: "fresh-duplicate-end" })).toThrow(/UNIQUE constraint failed/i);
    expect(() => store.sqlite.prepare("UPDATE studio_run_notices SET kind = NULL WHERE notice_id = ?").run(original.notice_id)).toThrow(/NOT NULL constraint failed/i);
    expect(store.notices.forRun(String(original.run_id))).toMatchObject([{ kind: "wait" }, { kind: "end" }]);
    expect(store.sqlite.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
  });
});
