// A chat is kept or goes as a whole on the Postgres run store too (store/retention-chats.test.ts has the SQLite store's cases).
// Runs only when OMEGA_TEST_POSTGRES_URL names a database; otherwise reported as skipped. The URL is not printed.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { StudioDevStore } from "../store/dev-store.js";
import { DEFAULT_STUDIO_RETENTION, type StudioRetentionPolicy } from "../store/retention.js";
import { KEEP_ALL_RUNS } from "../store/retention-setting.js";
import { scheduleStudioRetentionOnUrl } from "../store/retention-url.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const workflow = {
  id: "echo",
  name: "Echo",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "final", kind: "output" },
  ],
  edges: [{ id: "e", source: "input", target: "final" }],
};

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A database of its own on the server, the store opened on it, and rows written as an attempt writes them. */
async function open() {
  const name = `omega_chats_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  cleanups.push(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  const own = new URL(url!);
  own.pathname = `/${name}`;
  const external = await openStudioRunStoreUrl(own.href);
  const devStore = await StudioDevStore.open({
    location: ":memory:",
    runs: external.runs,
    runStore: { ...external.store, close: () => external.close() },
  });
  const db = new pg.Client({ connectionString: own.href, options: "-c search_path=omega_studio" });
  await db.connect();
  cleanups.push(
    () => devStore.close(),
    () => db.end(),
  );
  const thread = (id: string) =>
    db.query(
      `INSERT INTO studio_threads (id, entry_id, name, metadata_json, created_at, updated_at) VALUES ($1, 'echo', $1, '{}', $2, $2)`,
      [id, ago(90)],
    );
  const turn = async (id: string, days: number, threadId: string | null, status = "succeeded") => {
    await db.query(
      `INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
      VALUES ($1, 'echo', $2, 1, 't', $3, $3, $3, $4, '{"input":1}', '[]', '[]')`,
      [id, status, ago(days), JSON.stringify(workflow)],
    );
    await db.query(
      "INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES ($1, $2, 'echo', $3)",
      [id, threadId, ago(days)],
    );
  };
  const pass = (policy?: Partial<StudioRetentionPolicy>) =>
    devStore.applyRetentionOnUrl({ ...DEFAULT_STUDIO_RETENTION, ...policy });
  const left = async () =>
    (await db.query("SELECT id FROM studio_runs ORDER BY id")).rows.map((row) => String(row.id));
  return { devStore, db, own, thread, turn, pass, left };
}

describe.skipIf(url === undefined || url === "")(
  "retention on a run store URL keeps or deletes a chat as a whole (OMEGA_TEST_POSTGRES_URL)",
  () => {
    it("keeps every turn of a chat in use, removes an old chat whole and leaves its row, and removes a single old run", async () => {
      const { db, thread, turn, pass, left } = await open();
      await thread("porto");
      await turn("rule", 40, "porto");
      await turn("later", 15, "porto");
      await thread("old");
      await turn("o1", 60, "old");
      await turn("o2", 31, "old");
      await thread("open");
      await turn("w1", 60, "open");
      await turn("w2", 50, "open", "waiting");
      await turn("alone", 40, null);
      expect([...(await pass()).deletedRunIds].sort()).toEqual(["alone", "o1", "o2"]);
      expect(await left()).toEqual(["later", "rule", "w1", "w2"]);
      expect((await db.query("SELECT id FROM studio_threads ORDER BY id")).rows).toHaveLength(3);
    }, 60_000);

    it("keeps a chat with a schedule, one a message is being sent to, one with a new turn, and one another transaction holds", async () => {
      const { db, own, thread, turn, pass, left } = await open();
      for (const id of ["monthly", "sending", "held"]) {
        await thread(id);
        await turn(`${id}-1`, 40, id);
      }
      await db.query(
        `INSERT INTO studio_crons (id, thread_id, entry_id, schedule, timezone, request_json, created_at, created_by, updated_at)
      VALUES ('cron', 'monthly', 'echo', '0 0 1 * *', 'UTC', '{}', $1, 'me', $1)`,
        [ago(90)],
      );
      await db.query(
        "INSERT INTO studio_chat_starts (thread_id, pid, server) VALUES ('sending', $1, 'another-server')",
        [process.ppid],
      );
      const other = new pg.Client({ connectionString: own.href });
      await other.connect();
      cleanups.push(() => other.end());
      await other.query("BEGIN");
      await other.query("SELECT pg_advisory_xact_lock(hashtext('omega-studio-chat-start:held'))");
      expect((await pass()).deletedRunIds).toEqual([]);
      await other.query("ROLLBACK");
      await db.query("DELETE FROM studio_chat_starts");
      expect([...(await pass()).deletedRunIds].sort()).toEqual(["held-1", "sending-1"]);
      expect(await left()).toEqual(["monthly-1"]);
      expect((await db.query("SELECT id FROM studio_crons")).rows).toHaveLength(1);
    }, 60_000);

    it("takes a chat longer than a pass and than one round of locks in one pass, never half of it", async () => {
      const { thread, turn, pass, left } = await open();
      await thread("long");
      for (let n = 0; n < 130; n++) await turn(`l${String(n).padStart(3, "0")}`, 60, "long");
      await thread("short");
      for (let n = 0; n < 3; n++) await turn(`s${n}`, 50, "short");
      const first = await pass({ maxDeletes: 5 });
      expect(first.deletedRunIds).toHaveLength(130);
      expect(first.remaining).toBe(3);
      expect(await left()).toEqual(["s0", "s1", "s2"]);
      expect((await pass({ maxDeletes: 5 })).deletedRunIds).toHaveLength(3);
    }, 120_000);

    it("over the size budget removes the chat used longest ago whole, and none used within the last day", async () => {
      const { thread, turn, pass, left } = await open();
      await thread("stale");
      await turn("s1", 20, "stale");
      await turn("s2", 10, "stale");
      await thread("today");
      await turn("t1", 25, "today");
      await turn("t2", 0, "today");
      const report = await pass({ maxBytes: 1 });
      expect([...report.deletedRunIds].sort()).toEqual(["s1", "s2"]);
      expect([...report.graceKeptRunIds].sort()).toEqual(["t1", "t2"]);
      expect(await left()).toEqual(["t1", "t2"]);
    }, 60_000);

    it("names the runs of all passes of one clean-up, and a store that keeps everything loses none", async () => {
      const { devStore, db, turn } = await open();
      await turn("first", 60, null);
      await db.query(`INSERT INTO studio_runs SELECT (jsonb_populate_record(r, jsonb_build_object('id', 'more_' || n))).*
        FROM studio_runs r, generate_series(1, 619) n WHERE r.id = 'first'`);
      const count = async () =>
        Number((await db.query("SELECT COUNT(*) AS count FROM studio_runs")).rows[0].count);
      const told = vi.fn();
      const keeping = await scheduleStudioRetentionOnUrl(devStore, undefined, {
        policy: KEEP_ALL_RUNS,
        onRemoved: told,
      });
      await keeping.stop();
      expect(keeping.first).toMatchObject({ applied: true, deletedRunIds: [], overBudget: false });
      expect(await count()).toBe(620);
      expect(told).not.toHaveBeenCalled();
      const cleaning = await scheduleStudioRetentionOnUrl(devStore, undefined, { onRemoved: told });
      await cleaning.stop();
      expect(await count()).toBe(0);
      expect(cleaning.first.deletedRunIds).toHaveLength(620);
      expect(told.mock.calls).toEqual([[{ at: cleaning.first.at, runs: 620, atStart: true }]]);
    }, 60_000);
  },
);
