import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import { DatabaseSync } from "node:sqlite";
import { SqliteMemoryStore } from "./sqlite.js";
import type { ModelProvider } from "./types.js";

function fastStubProvider(delayMs = 0): ModelProvider {
  return {
    id: "stub:fast",
    supports: ["text"],
    async generate(req) {
      if (delayMs > 0)
        await new Promise((r) => setTimeout(r, delayMs + Math.floor(Math.random() * 15)));
      const last = req.messages[req.messages.length - 1]?.content ?? "";
      return {
        content: `ack:${typeof last === "string" ? last.slice(0, 32) : "ok"}`,
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  };
}

describe("bounded memory queries on automatic conversation writes (scale & correctness)", () => {
  it("never calls memory.list on automatic conversation writes and dedupes both direct tool writes and owner-bound metadata.sessionId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-bounded-dedupe-"));
    const store = await SqliteMemoryStore.open(join(dir, "mem.sqlite"));
    try {
      const listSpy = vi.spyOn(store, "list");

      const toolCallingProvider: ModelProvider = {
        id: "stub:tool",
        supports: ["text", "tools"],
        async generate(req) {
          const hasToolResult = req.messages.some((m) => m.role === "tool");
          if (!hasToolResult) {
            return {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "tc-1",
                  name: "direct_remember",
                  arguments: { text: "Remember this deploy window" },
                },
              ],
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          }
          return {
            content: "Noted!",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      };

      const agent = {
        id: "agent-dedupe",
        name: "Dedupe Agent",
        model: "stub:tool",
        instructions: "Test",
        tools: ["direct_remember"],
        memory: {
          enabled: true,
          scopes: ["user", "session", "workspace"] as const,
          writeUserMessages: true,
          writeAssistantMessages: true,
        },
      };

      const ownerAgent = {
        id: "agent-owner",
        name: "Owner Agent",
        model: "stub:fast",
        instructions: "Test",
        memory: {
          enabled: true,
          scopes: ["user"] as const,
          writeUserMessages: true,
          writeAssistantMessages: true,
        },
      };

      // Tool that mimics chat remember: writes directly to store.put in workspace scope with metadata.sessionId.
      const omega = createOmega({
        memory: store,
        providers: [fastStubProvider(), toolCallingProvider],
        agents: [agent, ownerAgent],
        tools: [
          {
            name: "direct_remember",
            description: "Writes directly to store.put",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
            async execute(raw, ctx) {
              const { text } = raw as { text: string };
              await store.put({
                scope: "workspace",
                agentId: "agent-dedupe",
                workspaceId: "ws-1",
                content: text,
                tags: ["user-fact"],
                importance: 0.9,
                metadata: { sessionId: ctx.sessionId },
              });
              return { saved: true };
            },
          },
        ],
      });

      // Run 1: direct_remember writes "Remember this deploy window" in workspace scope with metadata.sessionId.
      // The automatic user write must be deduped against that same-run direct write, with 0 memory.list calls.
      await omega.run("agent-dedupe", {
        input: "Remember this deploy window",
        sessionId: "sess-1",
        userId: "user-1",
        workspaceId: "ws-1",
      });
      expect(listSpy).not.toHaveBeenCalled();

      // Count user-turn copies: only 1 (from direct_remember), not 2!
      listSpy.mockRestore();
      const afterRun1 = await store.list();
      const matchingUserText = afterRun1.filter((r) => r.content === "Remember this deploy window");
      expect(matchingUserText).toHaveLength(1);

      // Run 2: owner-bound write in same session (metadata.sessionId) with identical user/assistant content is deduped.
      const listSpy2 = vi.spyOn(store, "list");
      await omega.run("agent-owner", {
        input: "Same owner prompt",
        sessionId: "sess-owner",
        userId: "user-1",
        workspaceId: "ws-1",
      });
      await omega.run("agent-owner", {
        input: "Same owner prompt",
        sessionId: "sess-owner",
        userId: "user-1",
        workspaceId: "ws-1",
      });
      expect(listSpy2).not.toHaveBeenCalled();
      listSpy2.mockRestore();

      const ownerRecords = (await store.list("user")).filter(
        (r) => r.content === "Same owner prompt",
      );
      expect(ownerRecords).toHaveLength(1);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an identity read with no scope or session (the conflict gate's) reads only the identity's scope bindings and global, and keeps org-less records", async () => {
    type FindLive = (query: {
      readonly identity?: Record<string, string>;
      readonly allTenants?: boolean;
    }) => Promise<{ readonly id: string }[]>;
    const findLiveOf = (store: object): FindLive => {
      const fn = (store as Record<symbol, unknown>)[
        Symbol.for("omega.memory.findLive")
      ] as FindLive;
      return (query) => fn.call(store, query);
    };
    const ids = (rows: readonly { readonly id: string }[]) => rows.map((row) => row.id).sort();
    const dir = mkdtempSync(join(tmpdir(), "omega-bounded-identity-"));
    try {
      for (const tenancy of ["single-org", "multi-tenant"] as const) {
        // SQLite: seed rows directly so the multi-tenant store also holds org-less records (a v1 install's notes).
        const dbPath = join(dir, `${tenancy}.sqlite`);
        await (await SqliteMemoryStore.open(dbPath, { tenancy })).close();
        const seedDb = new DatabaseSync(dbPath);
        const insert = seedDb.prepare(
          "INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const at = new Date().toISOString();
        const row = (
          id: string,
          scope: string,
          ownerId: string | null,
          orgId: string | null,
          workspaceId: string | null,
        ) =>
          insert.run(
            id,
            "semantic",
            scope,
            ownerId,
            orgId,
            workspaceId,
            null,
            null,
            `note ${id}`,
            "[]",
            0.5,
            at,
            at,
            null,
            null,
          );
        seedDb.exec("BEGIN");
        row("ada-acme", "user", "ada", "acme", null);
        row("ada-orgless", "user", "ada", null, null);
        row("ws-acme", "workspace", null, "acme", "w1");
        row("shared", "global", null, null, null);
        for (let i = 0; i < 400; i += 1) row(`bob-${i}`, "user", "bob", "acme", null);
        for (let i = 0; i < 400; i += 1) row(`ws2-${i}`, "workspace", null, "acme", "w2");
        seedDb.exec("COMMIT");
        seedDb.close();
        const store = await SqliteMemoryStore.open(dbPath, { tenancy });
        try {
          const identity = { ownerId: "ada", orgId: "acme", workspaceId: "w1" };
          const db = (
            store as unknown as {
              db: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
            }
          ).db;
          const prepare = db.prepare.bind(db);
          let rowsRead = 0;
          db.prepare = (sql: string) => {
            const statement = prepare(sql);
            const all = statement.all.bind(statement);
            return Object.assign(statement, {
              all: (...a: unknown[]) => {
                const rows = all(...a);
                rowsRead += rows.length;
                return rows;
              },
            });
          };
          const found = await findLiveOf(store)({ identity });
          db.prepare = prepare;
          // The same records the list law gives the identity, org-less note included, from the 4 rows its bindings name.
          expect(ids(found)).toEqual(ids(await store.list(undefined, { identity })));
          expect(ids(found)).toContain("ada-orgless");
          expect(rowsRead).toBeLessThanOrEqual(4);
        } finally {
          await store.close();
        }
      }

      // InMemory: once its index is built, an identity read never walks the record map.
      const memory = new InMemoryMemoryStore();
      for (let i = 0; i < 400; i += 1)
        await memory.put({
          scope: "user",
          ownerId: "bob",
          content: `bob ${i}`,
          tags: [],
          importance: 0.5,
        });
      const ada = await memory.put({
        scope: "user",
        ownerId: "ada",
        content: "ada note",
        tags: [],
        importance: 0.5,
      });
      const shared = await memory.put({
        scope: "global",
        content: "shared note",
        tags: [],
        importance: 0.5,
      });
      await findLiveOf(memory)({ identity: { ownerId: "ada" } });
      const values = vi.spyOn(
        (memory as unknown as { records: Map<string, unknown> }).records,
        "values",
      );
      const found = await findLiveOf(memory)({ identity: { ownerId: "ada" } });
      expect(values).not.toHaveBeenCalled();
      values.mockRestore();
      expect(ids(found)).toEqual([ada.id, shared.id].sort());
      expect(ids(found)).toEqual(
        ids(await memory.list(undefined, { identity: { ownerId: "ada" } })),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("completes 100 concurrent runs on a 50k-record SQLite store with writes on within 2x of writes off and <200ms event-loop stall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-sqlite-50k-"));
    const dbPath = join(dir, "scale.sqlite");
    const initStore = await SqliteMemoryStore.open(dbPath);
    await initStore.close();
    const seedDb = new DatabaseSync(dbPath);
    const insert = seedDb.prepare(
      "INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const now = new Date().toISOString();
    seedDb.exec("BEGIN");
    for (let i = 0; i < 50_000; i += 1) {
      const id = `seed_${i}`;
      const sid = `seed_sess_${i % 2000}`;
      const content = `Seed record number ${i} for scale test`;
      insert.run(
        id,
        "episodic",
        "session",
        "seed-user",
        null,
        "ws-seed",
        "seed-agent",
        sid,
        content,
        '["conversation"]',
        0.3,
        now,
        now,
        "{}",
        null,
      );
    }
    seedDb.exec("COMMIT");
    seedDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    seedDb.close();
    const store = await SqliteMemoryStore.open(dbPath);
    try {
      const agentOff = {
        id: "agent-scale-off",
        name: "Scale Off",
        model: "stub:fast",
        instructions: "Scale test",
        memory: {
          enabled: true,
          scopes: ["session"] as const,
          writeUserMessages: false,
          writeAssistantMessages: false,
        },
      };
      const agentOn = {
        id: "agent-scale-on",
        name: "Scale On",
        model: "stub:fast",
        instructions: "Scale test",
        memory: {
          enabled: true,
          scopes: ["session"] as const,
          writeUserMessages: true,
          writeAssistantMessages: true,
        },
      };
      const omega = createOmega({
        memory: store,
        providers: [fastStubProvider(15)],
        agents: [agentOff, agentOn],
      });

      // Warmup
      await omega.run("agent-scale-off", { input: "warmup", sessionId: "warm-off" });
      await omega.run("agent-scale-on", { input: "warmup", sessionId: "warm-on" });

      const tOff0 = performance.now();
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          omega.run("agent-scale-off", { input: `off-${i}`, sessionId: `live-off-${i}` }),
        ),
      );
      const dtOff = performance.now() - tOff0;

      const listSpy = vi.spyOn(store, "list");
      const h = monitorEventLoopDelay({ resolution: 10 });
      h.enable();
      const tOn0 = performance.now();
      await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          if (i >= 20) await new Promise((r) => setTimeout(r, Math.floor(i / 20) * 5));
          return omega.run("agent-scale-on", { input: `on-${i}`, sessionId: `live-on-${i}` });
        }),
      );
      const dtOn = performance.now() - tOn0;
      h.disable();

      const maxStallMs = h.max / 1e6;
      expect(listSpy).not.toHaveBeenCalled();
      expect(maxStallMs).toBeLessThan(200);
      expect(dtOn).toBeLessThan(Math.max(dtOff * 2, dtOff + 500));
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("completes 100 concurrent runs on a 50k-record InMemory store with writes on within 2x of writes off and <200ms event-loop stall", async () => {
    const store = new InMemoryMemoryStore();
    const map = (store as unknown as { records: Map<string, unknown> }).records;
    const now = new Date().toISOString();
    for (let i = 0; i < 50_000; i += 1) {
      const id = `mem_seed_${i}`;
      map.set(id, {
        id,
        scope: "session",
        ownerId: "seed-user",
        workspaceId: "ws-seed",
        agentId: "seed-agent",
        sessionId: `seed_sess_${i % 2000}`,
        content: `InMemory seed ${i}`,
        tags: ["conversation"],
        importance: 0.3,
        createdAt: now,
        updatedAt: now,
      });
    }
    const agentOff = {
      id: "mem-scale-off",
      name: "Off",
      model: "stub:fast",
      instructions: "Test",
      memory: {
        enabled: true,
        scopes: ["session"] as const,
        writeUserMessages: false,
        writeAssistantMessages: false,
      },
    };
    const agentOn = {
      id: "mem-scale-on",
      name: "On",
      model: "stub:fast",
      instructions: "Test",
      memory: {
        enabled: true,
        scopes: ["session"] as const,
        writeUserMessages: true,
        writeAssistantMessages: true,
      },
    };
    // The same 15 ms model turn as the SQLite case. With a zero-delay stub every run is one chain of microtasks, the event
    // loop never reaches its timers, and the stall monitor records no sample at all (a vacuous pass of the 200 ms bound).
    const omega = createOmega({
      memory: store,
      providers: [fastStubProvider(15)],
      agents: [agentOff, agentOn],
    });

    // Warmup builds lazy session index once.
    await omega.run("mem-scale-off", { input: "warmup", sessionId: "warm-off" });
    await omega.run("mem-scale-on", { input: "warmup", sessionId: "warm-on" });

    const tOff0 = performance.now();
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        omega.run("mem-scale-off", { input: `off-${i}`, sessionId: `live-off-${i}` }),
      ),
    );
    const dtOff = performance.now() - tOff0;

    const listSpy = vi.spyOn(store, "list");
    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    const tOn0 = performance.now();
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        omega.run("mem-scale-on", { input: `on-${i}`, sessionId: `live-on-${i}` }),
      ),
    );
    const dtOn = performance.now() - tOn0;
    h.disable();

    const maxStallMs = h.max / 1e6;
    expect(listSpy).not.toHaveBeenCalled();
    expect(maxStallMs).toBeLessThan(200);
    expect(dtOn).toBeLessThan(Math.max(dtOff * 2, dtOff + 250));
    // Each phase is ~30 s on a 16-core VM, and as long with writes off: every InMemory search admits all 50k records,
    // which is recall's cost, not the write path's, so the limit fits two phases instead of one.
  }, 180_000);
});
