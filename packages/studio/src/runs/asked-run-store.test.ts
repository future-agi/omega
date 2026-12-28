import { expect, it } from "vitest";
import { openStudioSqlite } from "../store/sqlite.js";
import { ASKED_RUN_SCHEMA, sqliteAskedRuns, type StudioAskedRunUpdate } from "./asked-run-store.js";

const start = (id: string, callerId: string): StudioAskedRunUpdate => ({ kind: "start", run: {
  id, traceId: `trace_${id}`, askId: `ask_${id}`, agentId: "archivist", startedAt: "2026-01-01T00:00:00.000Z",
  askedBy: { runId: callerId, callId: `call_${id}`, agentId: "concierge", agentName: "Concierge" }
} });

it("admits descendants of a retained caller only under its own root and attempt", async () => {
  const db = await openStudioSqlite(":memory:");
  try {
    db.exec("CREATE TABLE studio_runs (id TEXT PRIMARY KEY, owner_attempt TEXT, status TEXT NOT NULL)");
    db.exec(ASKED_RUN_SCHEMA);
    db.exec("INSERT INTO studio_runs VALUES ('root', 'first', 'running'), ('other-root', 'other', 'running')");
    const store = sqliteAskedRuns(db);
    expect(await store.record("root", "first", start("child", "root"))).toBe(true);
    db.exec("UPDATE studio_runs SET status = 'succeeded', owner_attempt = NULL WHERE id = 'root'");
    expect(await store.record("root", "first", start("late-root-ask", "root"))).toBe(false);
    expect(await store.record("root", "first", start("descendant", "child"))).toBe(true);
    expect(await store.children("child")).toMatchObject([{ id: "descendant", parentId: "root" }]);
    // With the events of each, in order, however deep it stands.
    for (const [id, seq] of [["descendant", 2], ["child", 1], ["descendant", 1]] as const) await store.record("root", "first", { kind: "event", id, seq, event: { kind: `${id}-${seq}` } });
    expect((await store.under("root")).map(({ run, events }) => [run.id, run.parentId, events.map(({ seq, event }) => [seq, event.kind])]))
      .toEqual([["child", "root", [[1, "child-1"]]], ["descendant", "root", [[1, "descendant-1"], [2, "descendant-2"]]]]);
    expect(await store.under("other-root")).toEqual([]);
    db.exec("UPDATE studio_runs SET status = 'running', owner_attempt = 'replacement' WHERE id = 'root'");
    expect(await store.record("root", "replacement", start("wrong-attempt", "child"))).toBe(false);
    expect(await store.record("other-root", "other", start("wrong-root", "child"))).toBe(false);
    db.exec("DELETE FROM studio_runs WHERE id = 'root'");
    expect(await store.record("root", "first", start("deleted-root", "child"))).toBe(false);
    expect(await store.read("descendant")).toBeUndefined();
  } finally { db.close(); }
});
