import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  FORGET_MAX_MATCHES,
  MEMORY_USER_FACT_TAG,
  TUI_MEMORY_JSON_UNSUPPORTED,
  findForgetTargets,
  forgetUserFactsReport,
  forgetVerifiedUserFacts,
  formatTuiMemoryBoard,
  formatTuiMemorySearch,
  listProjectMemoryRecords,
  rememberVerifiedUserFact,
  searchProjectMemoryRecords,
  userFactContents
} from "./memory-operator.js";

const SCOPE = { projectId: "proj-a", sessionId: "sess-1", agentId: "omega-chat" };

async function seedStore() {
  const store = new InMemoryMemoryStore();
  await store.put({
    scope: "workspace",
    workspaceId: SCOPE.projectId,
    agentId: SCOPE.agentId,
    content: "I prefer ISO dates",
    tags: [MEMORY_USER_FACT_TAG],
    importance: 0.9
  });
  await store.put({
    scope: "workspace",
    workspaceId: SCOPE.projectId,
    agentId: SCOPE.agentId,
    content: "always use pnpm",
    tags: ["convention"],
    importance: 0.5
  });
  await store.put({
    scope: "session",
    sessionId: SCOPE.sessionId,
    agentId: SCOPE.agentId,
    content: "this session noted the payment bug",
    tags: ["session-note"],
    importance: 0.3
  });
  await store.put({
    scope: "workspace",
    workspaceId: "other-proj",
    agentId: SCOPE.agentId,
    content: "someone else's fact",
    tags: [MEMORY_USER_FACT_TAG],
    importance: 0.9
  });
  return store;
}

describe("memory-operator (shared TUI + line-mode contract)", () => {
  it("lists the full project table — conventions and session notes are not hidden behind user-facts", async () => {
    const store = await seedStore();
    const records = await listProjectMemoryRecords(store, SCOPE);
    expect(records.map((r) => r.content).sort()).toEqual([
      "I prefer ISO dates",
      "always use pnpm",
      "this session noted the payment bug"
    ].sort());
    expect(userFactContents(records)).toEqual(["I prefer ISO dates"]);
  });

  it("TUI board shows conventions so facts do not look vanished", async () => {
    const store = await seedStore();
    const board = formatTuiMemoryBoard(await listProjectMemoryRecords(store, SCOPE));
    expect(board).toContain("project memory (3)");
    expect(board).toContain("I prefer ISO dates");
    expect(board).toContain("convention — always use pnpm");
    expect(board).toContain("this session noted the payment bug");
    expect(board).not.toMatch(/Nothing saved yet/i);
  });

  it("empty user-facts still lists other project records instead of claiming nothing is saved", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
      content: "always use pnpm",
      tags: ["convention"],
      importance: 0.5
    });
    const board = formatTuiMemoryBoard(await listProjectMemoryRecords(store, SCOPE));
    expect(board).toContain("saved facts: none yet");
    expect(board).toContain("always use pnpm");
    expect(board).not.toMatch(/Nothing saved yet/i);
  });

  it("/recall <query> searches the same project table both surfaces use", async () => {
    const store = await seedStore();
    const hits = await searchProjectMemoryRecords(store, "pnpm", SCOPE);
    expect(hits.map((r) => r.content)).toEqual(["always use pnpm"]);
    const copy = formatTuiMemorySearch("pnpm", hits);
    expect(copy).toContain("always use pnpm");
    expect(copy).toContain("/memory lists the full project table");
  });

  it("search-blind stores still match by substring so /recall cannot silently no-op", async () => {
    const inner = await seedStore();
    const store = {
      put: inner.put.bind(inner),
      list: inner.list.bind(inner),
      delete: inner.delete.bind(inner),
      search: async () => []
    } as unknown as InMemoryMemoryStore;
    const hits = await searchProjectMemoryRecords(store, "payment", SCOPE);
    expect(hits.map((r) => r.content)).toEqual(["this session noted the payment bug"]);
  });

  it("remember + forget share one user-fact tag and a list-scan fallback", async () => {
    const store = new InMemoryMemoryStore();
    const remembered = await rememberVerifiedUserFact(store, "I prefer ISO dates", SCOPE, "test");
    expect(remembered.ok).toBe(true);
    const listed = await listProjectMemoryRecords(store, SCOPE);
    expect(listed[0]?.tags).toContain(MEMORY_USER_FACT_TAG);
    const blind = {
      put: store.put.bind(store),
      list: store.list.bind(store),
      delete: store.delete.bind(store),
      search: async () => []
    } as unknown as InMemoryMemoryStore;
    const targets = await findForgetTargets(blind, "ISO", SCOPE);
    expect(targets).toHaveLength(1);
    expect(FORGET_MAX_MATCHES).toBe(5);
  });

  it("TUI --json is documented as unsupported, not faked", () => {
    const board = formatTuiMemoryBoard([], { jsonRequested: true });
    expect(board).toContain(TUI_MEMORY_JSON_UNSUPPORTED);
  });
});

class DeleteThrowsStore extends InMemoryMemoryStore {
  override async delete(): Promise<boolean> {
    throw new Error("disk full: delete refused");
  }
}

describe("F6: /forget reports a delete that failed", () => {
  it("lists the fact as failed (and still stored) when the store's delete throws", async () => {
    const store = new DeleteThrowsStore();
    await store.put({ scope: "workspace", workspaceId: SCOPE.projectId, agentId: SCOPE.agentId, content: "my passport is X123", tags: [MEMORY_USER_FACT_TAG], importance: 0.9 });
    const report = await forgetUserFactsReport(store, "passport", SCOPE);
    expect(report.erased).toEqual([]);
    expect(report.failed).toEqual([expect.objectContaining({ content: "my passport is X123", reason: expect.stringContaining("disk full") })]);
    expect((await store.list("workspace")).map((r) => r.content)).toContain("my passport is X123");
    expect(await forgetVerifiedUserFacts(store, "passport", SCOPE)).toEqual([]);
  });

  it("a store that answers false is a failure, a working store erases and reports no failure", async () => {
    const refusing = new InMemoryMemoryStore();
    refusing.delete = async () => false;
    await refusing.put({ scope: "workspace", workspaceId: SCOPE.projectId, agentId: SCOPE.agentId, content: "ssn 000", tags: [MEMORY_USER_FACT_TAG], importance: 0.9 });
    const refused = await forgetUserFactsReport(refusing, "ssn", SCOPE);
    expect(refused.failed).toHaveLength(1);
    const ok = await seedStore();
    const done = await forgetUserFactsReport(ok, "ISO dates", SCOPE);
    expect(done.failed).toEqual([]);
    expect(done.erased).toHaveLength(1);
    expect((await ok.list("workspace")).some((r) => r.content.includes("ISO dates"))).toBe(false);
  }, 20_000); // a refusing store makes verifiablyDeleteMemory re-read 5 times, 1.5 s apart
});

describe("BUG-012: /memory truncates long raw markdown entries cleanly", () => {
  it("caps project entries with a clean ellipsis instead of dumping walls of raw markdown", async () => {
    const store = new InMemoryMemoryStore();
    const huge = `User: What are all your capabilities? Assistant: ${"## Section with markdown details and bullet lists ".repeat(20)}`;
    await store.put({
      scope: "workspace",
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
      content: huge,
      tags: ["turn"],
      importance: 0.5
    });
    const records = await listProjectMemoryRecords(store, SCOPE);
    const lines = formatTuiMemoryBoard(records).split("\n");
    const entryLine = lines.find((line) => line.includes("User: What are all your capabilities?"));
    expect(entryLine).toBeDefined();
    expect(entryLine!.length).toBeLessThan(180);
    expect(entryLine!).toContain("…");
  });
});
