// What Home lists (STUDIO-10X §6.2): agents that can run, the rest under Needs attention in the server's words, the
// newest conversations, each agent's last run, and the words for what waits.
import { describe, expect, it } from "vitest";
import type { StudioChangeRun, StudioEntry, StudioInterrupt, StudioThread } from "@omega/studio-protocol/client";
import { AGENT_FIX, AGENTS_NOT_RUN_HERE, homeLists, NO_APP_FIX, NO_APP_HERE, lastRuns, plural, recentRows, relativeTime, threadLook, titleOf, waitingWhat } from "./home-model.js";

const entry = (id: string, extra: Partial<StudioEntry> = {}): StudioEntry => ({
  id, kind: "workflow", label: id[0]!.toUpperCase() + id.slice(1), source: { module: `./${id}.ts`, export: "workflow" }, status: "ready", loadError: null,
  runnable: true, default: false, fingerprint: null, ...extra
} as StudioEntry);
const AT = Date.parse("2026-10-16T12:00:00.000Z");
const ago = (seconds: number) => new Date(AT - seconds * 1000).toISOString();
const thread = (id: string, entryId: string, updated: number, extra: Partial<StudioThread> = {}): StudioThread => ({
  id, entryId, name: "Thread 1", metadata: {}, status: "idle", runs: [{ id: `run-${id}`, status: "succeeded", toolCallWaiting: false }], runCount: 1,
  lastRunId: `run-${id}`, lastRunStatus: "succeeded", createdAt: ago(updated), updatedAt: ago(updated), ...extra
});

describe("Home's lists", () => {
  it("keep manifest order for agents that run, and put the rest under Needs attention with the server's words and fix", () => {
    const lists = homeLists([
      entry("support"),
      entry("legacy", { status: "error", runnable: false, loadError: { code: "missing_dependency", message: 'package "@acme/crm" is missing\nstack…', hint: "Run pnpm add @acme/crm" } }),
      entry("chat", { kind: "agent", runnable: false }),
      entry("appless", { runnable: false }),
      entry("router")
    ]);
    expect(lists.agents.map((item) => item.id)).toEqual(["support", "router"]);
    expect(lists.attention).toEqual([
      { entryId: "legacy", label: "Legacy", problem: 'package "@acme/crm" is missing', fix: "Run pnpm add @acme/crm" },
      { entryId: "chat", label: "Chat", problem: AGENTS_NOT_RUN_HERE, fix: AGENT_FIX },
      { entryId: "appless", label: "Appless", problem: NO_APP_HERE, fix: NO_APP_FIX }
    ]);
    // Every state names its next action (§1), in the product's words: no roadmap words, no ids.
    for (const item of lists.attention) {
      expect(item.fix).toBeDefined();
      expect(`${item.problem} ${item.fix}`).not.toMatch(/slice|lane|later|coming soon/i);
    }
  });

  it("say a load error without the server's Entry \"id\" prefix: the agent's name is beside it, in words (§4)", () => {
    const syntax = entry("support", { status: "error", runnable: false,
      loadError: { code: "module_failed", message: 'Entry "support": ./entries/support.ts:87 has a syntax error: Unexpected token', hint: null } });
    const missing = entry("legacy", { status: "error", runnable: false,
      loadError: { code: "missing_dependency", message: 'Entry "legacy" needs the package "@acme/crm", which is not installed in this project.', hint: null } });
    expect(homeLists([syntax, missing]).attention.map((item) => item.problem)).toEqual([
      "./entries/support.ts:87 has a syntax error: Unexpected token",
      'needs the package "@acme/crm", which is not installed in this project.'
    ]);
  });

  it("know each agent's newest run, whichever thread it was on", () => {
    const runs: Record<string, StudioChangeRun> = {
      a: { id: "a", threadId: "t1", entryId: "support", status: "succeeded", toolCallWaiting: false, attempt: 1, lastCheckpointId: null, updatedAt: ago(300) },
      b: { id: "b", threadId: null, entryId: "support", status: "failed", toolCallWaiting: false, attempt: 1, lastCheckpointId: null, updatedAt: ago(60) },
      c: { id: "c", threadId: null, entryId: null, status: "failed", toolCallWaiting: false, attempt: 1, lastCheckpointId: null, updatedAt: ago(1) }
    };
    expect(Object.fromEntries(lastRuns(runs))).toEqual({ support: { at: ago(60), status: "failed" } });
  });

  it("list the five newest conversations that ran, each with what titles it (conversation-title.ts)", () => {
    const threads = Object.fromEntries([
      thread("t1", "support", 600, { name: "My order A-1001 never arrived" }),
      thread("t2", "support", 30, { runCount: 2 }),
      thread("t3", "router", 10, { runCount: 0, runs: [] }),
      ...[4, 5, 6, 7, 8].map((n) => thread(`t${n}`, "router", 1000 + n))
    ].map((item) => [item.id, item]));
    const rows = recentRows(threads, [entry("support"), entry("router")]);
    expect(rows.map((row) => row.threadId)).toEqual(["t2", "t1", "t4", "t5", "t6"]);
    expect(rows[0]).toMatchObject({ agent: "Support", thread: { id: "t2", name: "Thread 1" }, turns: 2 });
    expect(rows[1]).toMatchObject({ thread: { name: "My order A-1001 never arrived" } });
  });

  it("word a conversation's status by the one vocabulary", () => {
    expect(threadLook({ status: "busy", lastRunStatus: "running" })?.word).toBe("Running");
    expect(threadLook({ status: "waiting", lastRunStatus: "running" })?.word).toBe("Waiting for you");
    expect(threadLook({ status: "error", lastRunStatus: "failed" })?.word).toBe("Failed");
    expect(threadLook({ status: "idle", lastRunStatus: "succeeded" })?.word).toBe("Done");
    expect(threadLook({ status: "idle", lastRunStatus: "cancelled" })?.word).toBe("Stopped");
    expect(threadLook({ status: "idle", lastRunStatus: null })).toBeUndefined();
  });

  it("say what waits in words, with the tool's name for a tool call", () => {
    const item = (extra: Partial<StudioInterrupt>) => ({ kind: "approval", tool: null, ...extra }) as StudioInterrupt;
    expect(waitingWhat(item({}), "Review gate")).toBe("Review gate needs your approval");
    expect(waitingWhat(item({ kind: "wait" }), "Support")).toBe("Support needs an answer");
    expect(waitingWhat(item({ kind: "tool", tool: { toolName: "write_file", callId: "c", inputSchema: null, tag: null, risk: null } }), "Support"))
      .toBe("Support wants to run write_file");
  });
});

describe("Home's words", () => {
  it("say how long ago in plain words", () => {
    expect(relativeTime(ago(5), AT)).toBe("just now");
    expect(relativeTime(ago(170), AT)).toBe("3 min ago");
    expect(relativeTime(ago(2 * 3600), AT)).toBe("2 h ago");
    expect(relativeTime(ago(3 * 86400), AT)).toBe("3 days ago");
    expect(relativeTime(ago(-30), AT)).toBe("just now");
    expect(relativeTime("not a date", AT)).toBe("");
  });

  it("cut a title at a word, at 60 characters, and count turns", () => {
    expect(titleOf("My order A-1001 never arrived")).toBe("My order A-1001 never arrived");
    const long = "My order A-1001 never arrived and the tracking page says it was delivered to someone else entirely";
    const title = titleOf(long);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title.endsWith("…")).toBe(true);
    expect(long.startsWith(title.slice(0, -1))).toBe(true);
    expect(titleOf("  two\n lines ")).toBe("two lines");
    expect(plural(1, "turn")).toBe("1 turn");
    expect(plural(2, "turn")).toBe("2 turns");
  });
});
