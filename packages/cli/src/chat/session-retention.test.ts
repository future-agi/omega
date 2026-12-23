import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, type AgentSpec, type DurableRunRecord } from "@omega/core";
import { registerLiveSession } from "./live-sessions.js";
import { bindLiveChatSession, switchLiveChatSession } from "./session-switch.js";
import {
  DEFAULT_CHAT_SESSION_RETENTION_POLICY,
  planChatSessionRetention,
  pruneChatSessions,
} from "./session-retention.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" },
};

function record(
  id: string,
  sessionId: string,
  updatedAt: string,
  metadata: Record<string, unknown> = {},
): DurableRunRecord {
  return {
    id,
    agent: AGENT,
    input: { input: "", sessionId, workspaceId: "project-a" },
    status: "succeeded",
    sessionId,
    traceId: `trace-${id}`,
    createdAt: updatedAt,
    updatedAt,
    checkpoints: [],
    metadata: {
      chatSessionId: sessionId,
      projectId: "project-a",
      transcript: [{ role: "user", content: id }],
      ...metadata,
    },
  } as unknown as DurableRunRecord;
}

describe("chat session retention", () => {
  it("keeps a session that is open in another running chat, and the one this chat moved to", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-retention-open-"));
    try {
      const env = { OMEGA_HOME: root };
      const store = new InMemoryDurableRunStore();
      const removed: string[] = [];
      Object.assign(store, {
        removeSessionRecords: async (ids: readonly string[]) => {
          removed.push(...ids);
          return ids.length;
        },
      });
      const day = "2026-01-01T00:00:00.000Z";
      const records = ["startup", "moved-to", "open", "closed", "newest"].map((id) =>
        record(id, id, day),
      );
      bindLiveChatSession(store, { sessionId: "startup", recordId: "startup" });
      switchLiveChatSession(store, { sessionId: "moved-to", recordId: "moved-to" });
      // The parent process stands in for the other chat: it is running, and it is not this one.
      registerLiveSession({
        sessionId: "open",
        workspace: root,
        surface: "line",
        env,
        pid: process.ppid,
      });
      const policy = { warningBytes: 1, maxCount: 1 };
      const result = await pruneChatSessions(store, "project-a", "startup", undefined, {
        env,
        policy,
        records,
      });
      expect(removed).toEqual(["closed"]);
      expect(result.protectedSessions).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("selects old and over-count records while protecting current, titled and pinned sessions", () => {
    const records = [
      record("current", "current", "2026-12-19T00:00:00.000Z"),
      record("titled", "titled", "2026-01-01T00:00:00.000Z", { sessionTitle: "Keep this" }),
      record("pinned", "pinned", "2026-01-02T00:00:00.000Z", { sessionPinned: true }),
      record("old", "old", "2026-01-03T00:00:00.000Z"),
      record("new", "new", "2026-12-18T00:00:00.000Z"),
    ];
    const plan = planChatSessionRetention(
      records,
      "project-a",
      "current",
      undefined,
      { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, maxAgeDays: 30, maxCount: 3 },
      new Date("2026-12-20T00:00:00.000Z"),
    );

    expect(plan.totalSessions).toBe(5);
    expect(plan.protectedSessions).toBe(3);
    expect(plan.candidateIds).toEqual(expect.arrayContaining(["old"]));
    expect(plan.candidateIds).not.toEqual(expect.arrayContaining(["current", "titled", "pinned"]));
  });

  it("counts a session that holds only prompts waiting in its queue", () => {
    const waiting = { version: 1, items: [{ id: 1, input: "Later, please" }] };
    const plan = planChatSessionRetention(
      [
        record("empty", "empty", "2026-01-01T00:00:00.000Z", { transcript: [] }),
        record("queued", "queued", "2026-01-02T00:00:00.000Z", {
          transcript: [],
          tuiTurnQueue: waiting,
        }),
        record("drained", "drained", "2026-01-03T00:00:00.000Z", {
          transcript: [],
          tuiTurnQueue: { version: 1, items: [] },
        }),
        record("new", "new", "2026-12-19T00:00:00.000Z"),
      ],
      "project-a",
      undefined,
      undefined,
      { warningBytes: 1, maxCount: 1 },
      new Date("2026-12-20T00:00:00.000Z"),
    );
    expect(plan.candidateIds).toEqual(["queued"]);
  });

  it("keeps a newer session when a protected one is the oldest record", () => {
    const plan = planChatSessionRetention(
      [
        record("current", "current", "2026-01-01T00:00:00.000Z"),
        record("older", "older", "2026-12-18T00:00:00.000Z"),
        record("new", "new", "2026-12-19T00:00:00.000Z"),
      ],
      "project-a",
      "current",
      undefined,
      { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, maxCount: 1 },
      new Date("2026-12-20T00:00:00.000Z"),
    );

    expect(plan.candidateIds).toEqual(["older"]);
  });

  it("keeps a newer session when only protected ones are over the size limit", () => {
    const current = record("current", "current", "2026-01-01T00:00:00.000Z");
    const recent = record("new", "new", "2026-12-19T00:00:00.000Z");
    const plan = planChatSessionRetention(
      [current, recent],
      "project-a",
      "current",
      undefined,
      { warningBytes: 1, maxBytes: Buffer.byteLength(JSON.stringify(recent), "utf8") },
      new Date("2026-12-20T00:00:00.000Z"),
    );
    expect(plan.candidateIds).toEqual([]);
  });

  it("counts a save by an older version as a message", () => {
    const [said, saved, later] = ["2026-12-01", "2026-12-04", "2026-12-05"].map(
      (day) => `${day}T00:00:00.000Z`,
    ) as [string, string, string];
    const candidates = (metadata: Record<string, string>) =>
      planChatSessionRetention(
        [
          record("went-on", "went-on", later, { lastMessageAt: said, ...metadata }),
          record("other", "other", "2026-12-03T00:00:00.000Z"),
        ],
        "project-a",
        undefined,
        undefined,
        { warningBytes: 1, maxCount: 1 },
        new Date("2026-12-20T00:00:00.000Z"),
      ).candidateIds;
    expect(candidates({ chatSavedAt: later })).toEqual(["went-on"]);
    // It was the last to save, or a newer version saved after it.
    expect(candidates({ chatSavedAt: said })).toEqual(["other"]);
    expect(candidates({ chatSavedAt: later, chatOlderVersionSavedAt: saved })).toEqual(["other"]);
  });

  it("orders sessions by their last message, not by a later write to the record", () => {
    const plan = planChatSessionRetention(
      [
        record("first", "first", "2026-12-19T00:00:00.000Z", {
          lastMessageAt: "2026-12-01T00:00:00.000Z",
        }),
        record("newer", "newer", "2026-12-02T00:00:00.000Z"),
      ],
      "project-a",
      undefined,
      undefined,
      { warningBytes: 1, maxCount: 1 },
      new Date("2026-12-20T00:00:00.000Z"),
    );
    expect(plan.candidateIds).toEqual(["first"]);
  });

  it("keeps recent sessions that fit once the count and age rules have freed space", () => {
    const old = record("old", "old", "2026-01-01T00:00:00.000Z", { padding: "x".repeat(10_000) });
    const recent = [
      record("recent-1", "recent-1", "2026-12-17T00:00:00.000Z"),
      record("recent-2", "recent-2", "2026-12-18T00:00:00.000Z"),
      record("recent-3", "recent-3", "2026-12-19T00:00:00.000Z"),
    ];
    const plan = (policy: { maxAgeDays?: number; maxCount?: number; maxBytes?: number }) =>
      planChatSessionRetention(
        [old, ...recent],
        "project-a",
        undefined,
        undefined,
        { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, ...policy },
        new Date("2026-12-20T00:00:00.000Z"),
      );
    const total = plan({}).totalBytes;

    // Removing "old" alone brings the total under the limit, whichever rule removed it.
    expect(plan({ maxAgeDays: 30, maxBytes: total - 5_000 }).candidateIds).toEqual(["old"]);
    expect(plan({ maxAgeDays: 3_650, maxCount: 3, maxBytes: total - 5_000 }).candidateIds).toEqual([
      "old",
    ]);
    // A limit the recent sessions still exceed removes the oldest of them and stops.
    const recentBytes = total - plan({ maxAgeDays: 30 }).candidateBytes;
    expect(plan({ maxAgeDays: 30, maxBytes: recentBytes - 1 }).candidateIds).toEqual([
      "old",
      "recent-1",
    ]);
  });

  it("scopes cleanup to the project and user and applies only through the store capability", async () => {
    const store = new InMemoryDurableRunStore();
    const old = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "old", workspaceId: "project-a" },
      metadata: { chatSessionId: "old", projectId: "project-a", userId: "dana" },
    });
    const otherUser = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "other", workspaceId: "project-a" },
      metadata: { chatSessionId: "other", projectId: "project-a", userId: "lee" },
    });
    const removable = store as InMemoryDurableRunStore & {
      removeSessionRecords(ids: readonly string[]): Promise<number>;
    };
    removable.removeSessionRecords = async (ids) => {
      for (const id of ids) await store.update(id, { metadata: { pruned: true } });
      return ids.length;
    };

    const result = await pruneChatSessions(store, "project-a", "live", "dana", {
      records: [
        { ...old, updatedAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" },
        {
          ...otherUser,
          updatedAt: "2026-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      policy: { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, maxAgeDays: 30 },
      now: new Date("2026-12-20T00:00:00.000Z"),
    });

    expect(result.removed).toBe(1);
    expect(result.candidateIds).toEqual([old.id]);
    expect((await store.get(otherUser.id))?.metadata?.pruned).toBeUndefined();
  });
});
