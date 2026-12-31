// A chat is kept or goes as a whole, by the age of its newest turn: on the real SQLite store and through a started server.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StartStudioServerOptions } from "../server.js";
import { StudioDevStore } from "./dev-store.js";
import {
  applyStudioRetention,
  DEFAULT_STUDIO_RETENTION,
  type StudioRetentionPolicy,
} from "./retention.js";
import type { SqliteConnection } from "./sqlite.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-01T12:00:00.000Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const echo: AgentWorkflow = {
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

async function open() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-retention-chats-"));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  let open = true;
  const close = () => {
    if (open) store.close();
    open = false;
  };
  cleanups.push(() => rm(dir, { recursive: true, force: true }), close);
  const thread = (id: string, name = id) =>
    store.threads.create({
      id,
      entryId: "echo",
      name,
      metadata: {},
      createdAt: ago(90),
      updatedAt: ago(90),
    });
  const turn = (
    id: string,
    days: number,
    threadId: string | null,
    more: { status?: string; adapter?: string; bytes?: number } = {},
  ) => {
    const at = ago(days),
      workflow =
        more.adapter === undefined ? echo : { ...echo, metadata: { studioAdapter: more.adapter } };
    store.sqlite
      .prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at,
      workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, 'echo', ?, 1, 't', ?, ?, ?, ?, ?, '[]', '[]')`)
      .run(
        id,
        more.status ?? "succeeded",
        at,
        at,
        at,
        JSON.stringify(workflow),
        JSON.stringify({ input: "x".repeat(more.bytes ?? 8) }),
      );
    store.threads.link({ runId: id, threadId, entryId: "echo", createdAt: at });
  };
  const pass = (
    policy?: Partial<StudioRetentionPolicy>,
    deletesChats = true,
    db: SqliteConnection = store.sqlite,
  ) =>
    applyStudioRetention(db, {
      ownsCoreRecords: true,
      now: NOW,
      deletesChats,
      policy: { ...DEFAULT_STUDIO_RETENTION, ...policy },
    });
  return { dir, location, store, thread, turn, pass, close };
}

describe("retention keeps or deletes a chat as a whole", () => {
  it("keeps every turn of a chat that was used in the last 30 days, and still removes a single old run", async () => {
    const { store, thread, turn, pass } = await open();
    thread("porto");
    turn("rule", 40, "porto");
    turn("second", 40, "porto");
    turn("later", 15, "porto");
    turn("alone", 40, null);
    expect(pass()).toMatchObject({ deletedRunIds: ["alone"], remaining: 0 });
    expect(store.threads.runsOf("porto")).toEqual(["rule", "second", "later"]);
    expect(store.index.get("rule")?.status).toBe("succeeded");
  });

  it("removes a chat with its name once its newest turn is older than 30 days, and never hands its id out again", async () => {
    const { store, thread, turn, pass } = await open();
    thread("old", "Warehouse Porto");
    turn("a", 60, "old");
    turn("b", 31, "old");
    expect([...pass().deletedRunIds].sort()).toEqual(["a", "b"]);
    expect(store.threads.get("old")).toBeUndefined();
    expect(store.sqlite.prepare("SELECT thread_id FROM studio_deleted_thread_ids").all()).toEqual([
      { thread_id: "old" },
    ]);
  });

  it("leaves the empty chat where a program may hold its id, and for an agent whose own process keeps the chat too", async () => {
    const { store, thread, turn, pass } = await open();
    thread("served");
    turn("a", 60, "served");
    expect(pass(undefined, false).deletedRunIds).toEqual(["a"]);
    expect(store.threads.get("served")).toBeDefined();
    thread("bridged");
    turn("b", 60, "bridged", { adapter: "bridge" });
    expect(pass().deletedRunIds).toEqual(["b"]);
    expect(store.threads.get("bridged")).toBeDefined();
  });

  it.each(["running", "waiting", "paused", "interrupted"])(
    "keeps a whole old chat while one of its turns is %s",
    async (status) => {
      const { store, thread, turn, pass } = await open();
      thread("open");
      turn("first", 60, "open");
      turn("ahead", 50, "open", { status });
      turn("last", 45, "open");
      expect(pass().deletedRunIds).toEqual([]);
      expect(store.threads.runsOf("open")).toHaveLength(3);
    },
  );

  it("keeps a chat with an Omega Agents turn whole", async () => {
    const { thread, turn, pass } = await open();
    thread("agents");
    turn("first", 60, "agents");
    turn("session", 50, "agents", { adapter: "omega-agent" });
    expect(pass()).toMatchObject({ deletedRunIds: [], skippedRunIds: ["session"] });
  });

  it("keeps an old chat that a schedule writes into, with its schedule, and one a message is being sent to", async () => {
    const { store, thread, turn, pass } = await open();
    thread("monthly");
    turn("report", 31, "monthly");
    store.sqlite
      .prepare(`INSERT INTO studio_crons (id, thread_id, entry_id, schedule, timezone, request_json, created_at, created_by, updated_at)
      VALUES ('cron', 'monthly', 'echo', '0 0 1 * *', 'UTC', '{}', ?, 'me', ?)`)
      .run(ago(90), ago(90));
    thread("sending");
    turn("before", 31, "sending");
    store.sqlite
      .prepare(
        "INSERT INTO studio_chat_starts (thread_id, pid, server) VALUES ('sending', ?, 'me')",
      )
      .run(process.pid);
    expect(pass().deletedRunIds).toEqual([]);
    expect(store.sqlite.prepare("SELECT id FROM studio_crons").all()).toEqual([{ id: "cron" }]);
    store.sqlite.exec("DELETE FROM studio_chat_starts");
    expect(pass().deletedRunIds).toEqual(["before"]);
  });

  it("over the size budget removes the chat used longest ago whole, and none used within the last day", async () => {
    const { store, thread, turn, pass } = await open();
    const bytes = 400_000;
    thread("stale");
    turn("s1", 20, "stale", { bytes });
    turn("s2", 10, "stale", { bytes });
    thread("today");
    turn("t1", 25, "today", { bytes });
    turn("t2", 0, "today", { bytes });
    const report = pass({ maxBytes: 1 });
    expect([...report.deletedRunIds].sort()).toEqual(["s1", "s2"]);
    expect([...report.graceKeptRunIds].sort()).toEqual(["t1", "t2"]);
    expect(report.overBudget).toBe(true);
    expect(store.threads.runsOf("today")).toEqual(["t1", "t2"]);
  });

  it("takes a chat longer than a pass in one pass, never half of it, and counts the runs that remain", async () => {
    const { store, thread, turn, pass } = await open();
    thread("long");
    for (let n = 0; n < 7; n++) turn(`l${n}`, 60 - n, "long");
    thread("short");
    for (let n = 0; n < 3; n++) turn(`s${n}`, 50 - n, "short");
    turn("one", 40, null);
    const first = pass({ maxDeletes: 3 });
    expect(first.deletedRunIds).toHaveLength(7);
    expect(first.remaining).toBe(4);
    expect(store.threads.runsOf("short")).toHaveLength(3);
    expect(pass({ maxDeletes: 3 })).toMatchObject({
      deletedRunIds: ["s0", "s1", "s2"],
      remaining: 1,
    });
    expect(pass({ maxDeletes: 3 })).toMatchObject({ deletedRunIds: ["one"], remaining: 0 });
  });

  it.each([
    [
      "a new turn",
      (db: SqliteConnection) => {
        db.prepare(
          "INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES ('new', 'chat', 'echo', ?)",
        ).run(ago(0));
      },
    ],
    [
      "a turn that goes on",
      (db: SqliteConnection) => {
        db.prepare("UPDATE studio_runs SET status = 'running' WHERE id = 'b'").run();
      },
    ],
    [
      "a turn that ended just now",
      (db: SqliteConnection) => {
        db.prepare("UPDATE studio_runs SET updated_at = ? WHERE id = 'b'").run(ago(0));
      },
    ],
  ])(
    "keeps the whole chat when it gets %s between the look and the delete",
    async (_what, change) => {
      const { store, thread, turn, pass } = await open();
      thread("chat");
      turn("a", 60, "chat");
      turn("b", 50, "chat");
      const db = store.sqlite;
      let changed = false;
      const racing: SqliteConnection = {
        exec: (sql) => db.exec(sql),
        close: () => db.close(),
        prepare: (sql) => {
          if (!changed && sql.startsWith("DELETE FROM studio_run_events")) {
            changed = true;
            change(db);
          }
          return db.prepare(sql);
        },
      };
      expect(pass(undefined, true, racing).deletedRunIds).toEqual([]);
      expect(changed).toBe(true);
      expect(store.index.get("a")).toBeDefined();
    },
  );

  it("is not held back by a link that is left over from a run that is gone", async () => {
    const { store, thread, turn, pass } = await open();
    thread("chat");
    turn("a", 60, "chat");
    turn("gone", 55, "chat");
    store.sqlite.exec("DELETE FROM studio_runs WHERE id = 'gone'");
    expect(pass().deletedRunIds).toEqual(["a"]);
    expect(store.threads.get("chat")).toBeUndefined();
  });

  it("does what the rule says on 25 random stores: no chat is ever left half", async () => {
    let seed = 7;
    const next = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * below);
    };
    let kept = 0,
      gone = 0;
    for (let round = 0; round < 25; round++) {
      const { store, thread, turn, pass, close } = await open();
      const chats = new Map<string, { ids: string[]; newest: number; open: boolean }>();
      for (let c = 0; c < 6; c++) {
        const id = `c${c}`,
          chat = { ids: [] as string[], newest: Infinity, open: false };
        thread(id);
        for (let n = 0; n <= next(6); n++) {
          const days = 2 + next(70),
            status = next(12) === 0 ? "waiting" : ["succeeded", "failed", "cancelled"][next(3)]!;
          turn(`${id}-${n}`, days, id, { status });
          chat.ids.push(`${id}-${n}`);
          chat.newest = Math.min(chat.newest, days);
          chat.open ||= status === "waiting";
        }
        chats.set(id, chat);
      }
      for (let guard = 0; guard < 20 && pass({ maxDeletes: 1 + next(8) }).remaining > 0; guard++);
      for (const [id, chat] of chats) {
        const goes = !chat.open && chat.newest > 30;
        expect(
          chat.ids.filter((run) => store.index.get(run) !== undefined),
          `round ${round}, ${id}`,
        ).toEqual(goes ? [] : chat.ids);
        expect(store.threads.get(id) === undefined, `round ${round}, ${id}`).toBe(goes);
        if (goes) gone++;
        else kept++;
      }
      close();
    }
    expect(Math.min(kept, gone)).toBeGreaterThan(15);
  }, 120_000);
});

describe("a started server", () => {
  const start = async (options: Partial<StartStudioServerOptions>) => {
    const made = await open();
    made.thread("living");
    made.turn("l1", 60, "living");
    made.turn("l2", 5, "living");
    made.thread("old");
    made.turn("o1", 60, "old");
    made.close();
    const devStore = await StudioDevStore.open({ location: made.location, clock: () => NOW });
    const project: StudioProject = {
      name: "retention",
      root: made.dir,
      source: "manifest",
      secretValues: [],
      entries: [
        {
          id: "echo",
          kind: "workflow",
          label: "echo",
          source: { module: "./echo.ts", export: "workflow" },
          body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } },
        },
      ],
    };
    const server = await startStudioServer({ project, devStore, ...options });
    cleanups.push(
      () => devStore.close(),
      () => server.close(),
    );
    return { devStore, server };
  };

  it("omega dev removes an old chat with its name and leaves the one in use alone", async () => {
    const { devStore, server } = await start({});
    expect(server.retention.deletedRunIds).toEqual(["o1"]);
    expect(devStore.threads.get("old")).toBeUndefined();
    expect(devStore.threads.runsOf("living")).toEqual(["l1", "l2"]);
  });

  it("omega serve keeps the old chat's id valid", async () => {
    const { devStore, server } = await start({
      identity: { mode: "serve", deployment: "main", authHandlers: false } as never,
    });
    expect(server.retention.deletedRunIds).toEqual(["o1"]);
    expect(devStore.threads.get("old")).toBeDefined();
    expect(devStore.threads.runsOf("living")).toEqual(["l1", "l2"]);
  });
});
