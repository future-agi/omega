// The rail's conversation count and "Delete conversations older than…" (thread-prune-r1). Deterministic component
// interactions: the real rail and list hook, local dependencies mocked; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { StudioInfo, StudioThread, StudioThreadList } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import type { RailThread } from "./shown-thread.js";
import { pruneAll, prunedWords, ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("../runs/RetentionNote.js", () => ({ RetentionNote: ({ of, rule }: { of: string; rule: boolean }) => <i>{`kept:${of}:${rule}`}</i> }));
vi.mock("../memory/MemoryStays.js", () => ({ MemoryStays: ({ runIds }: { runIds: readonly string[] }) => <i>{`memory:${runIds.join(",")}`}</i> }));
vi.mock("./ThreadRow.js", () => ({ ThreadRow: ({ shown }: { shown: RailThread }) => <li>{shown.thread.name}</li> }));

const NOW = new Date("2026-11-19T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "prune", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
// The clock when the age is chosen: mount settles 200 ms first, and the rail keeps that cutoff to confirm.
const CUTOFF_30 = new Date(NOW.getTime() + 200 - 30 * DAY).toISOString();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const thread = (id: string, updatedAt: string): StudioThread => ({
  id, name: `Conversation ${id}`, entryId: "support", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: updatedAt, updatedAt
});
// Oldest first, as the prune read asks for: two older than 30 days, one newer.
const threads = [thread("old_a", daysAgo(95)), thread("old_b", daysAgo(40)), thread("new_c", daysAgo(2))];
const page: StudioThreadList = { threads: [...threads].reverse(), total: 3, nextOffset: null };

let context: ReturnType<typeof useConnection>;
let props: ThreadsRailProps;
let host: ActionHost | undefined;
/** The list and count reads, typed by what the tests look at (the query) rather than the client's overloads. */
let list: MockInstance<(query?: Record<string, string>) => Promise<unknown>>;
let count: MockInstance<(filters?: unknown) => Promise<unknown>>;
const html = () => renderToStaticMarkup(host!.tree);
async function settle() { await vi.advanceTimersByTimeAsync(200); await host!.settle(); }
async function mount() { host = new ActionHost(() => <ThreadsRail {...props} />); await settle(); }
/** The prune request the client sent, by spying on the op the client must offer. */
function spyPrune(connection: StudioConnection) {
  return vi.spyOn(connection.api as unknown as { pruneThreads: (request: unknown) => Promise<unknown> }, "pruneThreads");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: { getItem: () => "open", setItem: vi.fn() } }));
  // The rail's ⋯ menu listens on the document for a click away and Esc on its ⋯ (Menu.tsx); this Node test has none of its own.
  vi.stubGlobal("document", new EventTarget());
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
  list = (vi.spyOn(connection.api, "listThreads") as unknown as typeof list).mockImplementation(async (query?: Record<string, string>) =>
    query?.order === "asc"
      ? { threads: threads.map(({ id, updatedAt }) => ({ id, updatedAt })), total: 3, nextOffset: null } as unknown as StudioThreadList
      : page);
  count = (vi.spyOn(connection.api, "countThreads") as unknown as typeof count).mockResolvedValue({ count: 128 });
  props = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
    navigate: vi.fn(), onChange: vi.fn(), newConversation: false };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the rail's conversation count and deleting old conversations", () => {
  it("the header shows the count from POST /threads/count", async () => {
    await mount();
    expect(count).toHaveBeenCalledWith({ entry: "support" });
    expect(controls(host!.tree, "rail-count")).toHaveLength(1);
    expect(html()).toContain("128 chats");
    count.mockResolvedValue({ count: 1 });
    props = { ...props, refresh: "run_2:succeeded" }; host!.render(); await settle();
    expect(html()).toContain("1 chat<");
    // A count the server cannot give shows none, never a guess.
    count.mockRejectedValue(new Error("no count here"));
    props = { ...props, refresh: "run_3:succeeded" }; host!.render(); await settle();
    expect(controls(host!.tree, "rail-count")).toHaveLength(0);
  });

  it("says how long a chat is kept under the list, and only what went when no chat is left", async () => {
    await mount();
    expect(html()).toContain("kept:chats:true");
    list.mockResolvedValue({ threads: [], total: 0, nextOffset: null });
    props = { ...props, refresh: "run_2:succeeded" }; host!.render(); await settle();
    expect(html()).toContain("kept:chats:false");
  });

  it("prune confirms and sends the age", async () => {
    const prune = spyPrune(context.connection).mockResolvedValue({ deleted: [], skipped: [], prunedCount: 0 });
    await mount();
    click(host!, "rail-menu");
    click(host!, "rail-prune");
    expect(controls(host!.tree, "prune-age")).toHaveLength(3);
    expect(html()).toMatch(/7 days[\s\S]*30 days[\s\S]*90 days/);
    click(host!, "prune-age", 1); await settle();
    // Oldest first, scoped to this agent, and of each chat only what the question needs.
    expect(list).toHaveBeenCalledWith({ entry: "support", select: "updatedAt,lastRunId", sort: "updatedAt", order: "asc", limit: "100", offset: "0" });
    expect(html()).toContain("Delete 2 chats not updated in the last 30 days?");
    // Nothing is deleted until the viewer confirms.
    expect(prune).not.toHaveBeenCalled();
    click(host!, "prune-confirm"); await settle();
    expect(prune).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledWith({ threadIds: ["old_a", "old_b"], strategy: "delete", updatedBefore: CUTOFF_30 });
  });

  it("offers all chats, also one of just now on a server whose clock is ahead, and deletes none that changed since", async () => {
    const ahead = new Date(NOW.getTime() + 60_000).toISOString();
    list.mockImplementation(async (query?: Record<string, string>) => query?.order === "asc"
      ? { threads: [...threads, thread("just_now", ahead)].map(({ id, updatedAt }) => ({ id, updatedAt })), total: 4, nextOffset: null } as unknown as StudioThreadList
      : page);
    const prune = spyPrune(context.connection).mockResolvedValue({ deleted: [], skipped: [], prunedCount: 0 });
    await mount();
    click(host!, "rail-menu");
    click(host!, "rail-prune");
    click(host!, "prune-all"); await settle();
    expect(html()).toContain("Delete all of this agent&#x27;s chats (4)? Their runs are deleted with them. This can&#x27;t be undone.");
    expect(prune).not.toHaveBeenCalled();
    click(host!, "prune-confirm"); await settle();
    expect(prune).toHaveBeenCalledWith({ threadIds: ["old_a", "old_b", "new_c", "just_now"], strategy: "delete", updatedBefore: new Date(Date.parse(ahead) + 1).toISOString() });
  });

  it("asks for the memory of the chats that go, newest first, also when the list shows none of them", async () => {
    const row = ({ id, updatedAt }: StudioThread, lastRunId: string | null) => ({ id, updatedAt, lastRunId });
    list.mockImplementation(async (query?: Record<string, string>) => query?.order === "asc"
      ? { threads: [row(threads[0]!, "run_a"), row(thread("never_ran", daysAgo(50)), null), row(threads[1]!, "run_b"), row(threads[2]!, "run_c")], total: 4, nextOffset: null } as unknown as StudioThreadList
      : { threads: [threads[2]!], total: 101, nextOffset: null });
    await mount();
    click(host!, "rail-menu"); click(host!, "rail-prune"); click(host!, "prune-age", 1); await settle();
    expect(html()).toContain("Delete 3 chats not updated in the last 30 days?");
    expect(html()).toContain("memory:run_b,run_a<");
  });

  it("says so when the agent has no chats at all", async () => {
    list.mockImplementation(async (query?: Record<string, string>) => query?.order === "asc" ? { threads: [], total: 0, nextOffset: null } as unknown as StudioThreadList : page);
    await mount();
    click(host!, "rail-menu");
    click(host!, "rail-prune");
    click(host!, "prune-all"); await settle();
    expect(html()).toContain("This agent has no chats. Nothing was deleted.");
  });

  it("the rail refreshes and says how many were deleted", async () => {
    spyPrune(context.connection).mockResolvedValue({
      deleted: [{ threadId: "old_a", deletedRunIds: [], keptRunIds: [] }, { threadId: "old_b", deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 2
    });
    await mount();
    const listsBefore = list.mock.calls.filter(([query]) => query?.order === "desc").length;
    const countsBefore = count.mock.calls.length;
    click(host!, "rail-menu"); click(host!, "rail-prune"); click(host!, "prune-age", 1); await settle();
    count.mockResolvedValue({ count: 126 });
    // The prune answers, then the rail reads again on its next tick.
    click(host!, "prune-confirm"); await settle(); await settle();
    expect(list.mock.calls.filter(([query]) => query?.order === "desc").length).toBeGreaterThan(listsBefore);
    expect(count.mock.calls.length).toBeGreaterThan(countsBefore);
    expect(html()).toContain("Deleted 2 chats.");
    expect(html()).toContain("126 chats");
    expect(props.onChange).toHaveBeenCalled();
    expect(controls(host!.tree, "prune-confirm")).toHaveLength(0);
  });

  it("read-only shows no prune", async () => {
    props = { ...props, readOnly: true } as ThreadsRailProps;
    await mount();
    expect(html()).toContain("128 chats");
    expect(controls(host!.tree, "rail-menu")).toHaveLength(0);
    expect(controls(host!.tree, "rail-prune")).toHaveLength(0);
  });

  it("a batch that fails stops the rest and still says what was deleted", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `t${i}`);
    const sent: number[] = [];
    const outcome = await pruneAll(async ({ threadIds }) => {
      sent.push(threadIds.length);
      if (sent.length === 3) throw new Error("server unavailable");
      return {
        deleted: threadIds.slice(1).map((threadId) => ({ threadId, deletedRunIds: [], keptRunIds: [] })),
        skipped: [{ threadId: threadIds[0]!, code: sent.length === 1 ? "thread_busy" : "thread_not_found" }], prunedCount: threadIds.length - 1
      };
    }, ids);
    expect(sent).toEqual([100, 100, 50]);
    expect(outcome).toMatchObject({ busy: 1, missing: 1, failure: "server unavailable" });
    expect(outcome.deleted).toHaveLength(198);
    expect(prunedWords(outcome)).toBe("Deleted 198 chats. 1 was kept because a run was executing; try again once it ends."
      + " 1 was already gone or not yours to delete. Then something went wrong, so the rest were not deleted: server unavailable. Try again to delete them.");
  });
});

describe("deleting old conversations: r3 guards", () => {
  const asc = (rows: readonly { id: string; updatedAt: string }[], query?: Record<string, string>) => {
    const offset = Number(query?.offset ?? "0"), limit = Number(query?.limit ?? "100");
    const slice = rows.slice(offset, offset + limit);
    return { threads: slice, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null } as unknown as StudioThreadList;
  };

  it("a conversation updated after choosing is not deleted at confirm", async () => {
    let rows = threads.map(({ id, updatedAt }) => ({ id, updatedAt }));
    list.mockImplementation(async (query?: Record<string, string>) => query?.order === "asc" ? asc(rows, query) : page);
    const prune = spyPrune(context.connection).mockImplementation(async (request) => ({
      deleted: (request as { threadIds: string[] }).threadIds.map((threadId) => ({ threadId, deletedRunIds: [], keptRunIds: [] })), skipped: [], prunedCount: 1
    }));
    await mount();
    click(host!, "rail-menu"); click(host!, "rail-prune"); click(host!, "prune-age", 1); await settle();
    expect(html()).toContain("Delete 2 chats not updated in the last 30 days?");
    // Meanwhile old_b gets a new message, and a day passes (a cutoff computed again would move).
    rows = [{ id: "old_a", updatedAt: daysAgo(95) }, { id: "new_c", updatedAt: daysAgo(2) }, { id: "old_b", updatedAt: NOW.toISOString() }];
    vi.setSystemTime(new Date(NOW.getTime() + DAY));
    click(host!, "prune-confirm"); await settle(); await settle();
    expect(prune).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledWith({ threadIds: ["old_a"], strategy: "delete", updatedBefore: CUTOFF_30 });
    expect(html()).toContain("Deleted 1 chat.");
    expect(html()).toContain("1 chat changed since you chose; it was kept.");
  });

  it("collects at most 1,000 and says so", async () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ id: `old_${String(i).padStart(4, "0")}`, updatedAt: daysAgo(400 - i / 10) }));
    list.mockImplementation(async (query?: Record<string, string>) => query?.order === "asc" ? asc(many, query) : page);
    const prune = spyPrune(context.connection).mockImplementation(async (request) => ({
      deleted: (request as { threadIds: string[] }).threadIds.map((threadId) => ({ threadId, deletedRunIds: [], keptRunIds: [] })), skipped: [], prunedCount: 100
    }));
    await mount();
    click(host!, "rail-menu"); click(host!, "rail-prune"); click(host!, "prune-age", 1); await settle();
    expect(list.mock.calls.filter(([query]) => query?.order === "asc")).toHaveLength(10);
    expect(html()).toContain("Delete 1000 chats not updated in the last 30 days?");
    expect(html()).toContain("These are the oldest 1,000; run it again for more.");
    click(host!, "prune-confirm"); await settle(); await settle(); await settle();
    expect(prune).toHaveBeenCalledTimes(10);
    expect(prune.mock.calls.flatMap(([request]) => (request as { threadIds: string[] }).threadIds)).toEqual(many.slice(0, 1000).map((row) => row.id));
  });

  it("stops deleting when the rail goes away", async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `old_${i}`, updatedAt: daysAgo(400 - i / 10) }));
    list.mockImplementation(async (query?: Record<string, string>) => query?.order === "asc" ? asc(many, query) : page);
    let release!: () => void;
    const first = new Promise<void>((done) => { release = done; });
    const prune = spyPrune(context.connection).mockImplementation(async (request) => {
      await first;
      return { deleted: (request as { threadIds: string[] }).threadIds.map((threadId) => ({ threadId, deletedRunIds: [], keptRunIds: [] })), skipped: [], prunedCount: 100 };
    });
    await mount();
    click(host!, "rail-menu"); click(host!, "rail-prune"); click(host!, "prune-age", 1); await settle();
    click(host!, "prune-confirm"); await settle();
    expect(prune).toHaveBeenCalledTimes(1);
    host!.unmount();
    release(); await vi.advanceTimersByTimeAsync(200);
    expect(prune).toHaveBeenCalledTimes(1);
  });
});

describe("deleting old conversations: the server re-checks age", () => {
  it("the rail sends updatedBefore with the chosen cutoff", async () => {
    const prune = spyPrune(context.connection).mockResolvedValue({ deleted: [], skipped: [], prunedCount: 0 });
    await mount();
    click(host!, "rail-menu"); click(host!, "rail-prune"); click(host!, "prune-age", 1); await settle();
    // A day passes before confirming: the cutoff stays the one chosen.
    vi.setSystemTime(new Date(NOW.getTime() + DAY));
    click(host!, "prune-confirm"); await settle(); await settle();
    expect(prune).toHaveBeenCalledWith({ threadIds: ["old_a", "old_b"], strategy: "delete", updatedBefore: CUTOFF_30 });
  });

  it("changed conversations are counted as kept", async () => {
    spyPrune(context.connection).mockResolvedValue({
      deleted: [{ threadId: "old_a", deletedRunIds: [], keptRunIds: [] }], skipped: [{ threadId: "old_b", code: "thread_changed" }], prunedCount: 1
    });
    await mount();
    click(host!, "rail-menu"); click(host!, "rail-prune"); click(host!, "prune-age", 1); await settle();
    click(host!, "prune-confirm"); await settle(); await settle();
    expect(html()).toContain("Deleted 1 chat.");
    expect(html()).toContain("1 chat changed since you chose; it was kept.");
    expect(html()).not.toContain("already gone");
  });
});
