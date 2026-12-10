// A conversation this page created is shown from the server's answer to the create (S1 fix round, finding 4: a first
// reply in Chat was missed while the workspace mounted again after the thread's own read). Every way a page creates a
// thread (Chat's and the rail's createNamedThread, a named run target, Home's startConversation) keeps the answer; the
// screen for that thread is the agent's workspace at once, never "loading"; the page's own read replaces it once in;
// a thread this page did not create waits for its read; a created thread that was deleted still says so.
import { describe, expect, it } from "vitest";
import type { StudioClient, StudioThread } from "@omega/studio-protocol/client";
import { startConversation } from "../home/start-conversation.js";
import { screenOf, shownRead, type DeletedThreads } from "../router/useScreen.js";
import { createdThread } from "./created-threads.js";
import { createNamedThread, startEntryRun } from "./run-target.js";

const AT = "2026-10-20T10:00:00.000Z";
const thread = (id: string, name: string, entryId: string | null = "support"): StudioThread => ({
  id, entryId, name, metadata: {}, status: "idle", runs: [], runCount: 0, lastRunId: null, lastRunStatus: null, createdAt: AT, updatedAt: AT
});
const none: DeletedThreads = { removed: new Set(), kept: new Map(), leaving: new Set() };
const route = (threadId: string) => ({ kind: "thread", threadId, runId: undefined, xray: 0 }) as const;

/** A server that answers creates with fresh ids and records the calls a page made. */
function fakeApi(prefix: string) {
  let next = 0;
  const calls: string[] = [];
  const api = {
    listThreads: async () => { calls.push("list"); return { threads: [], total: 2, nextOffset: null }; },
    createThread: async (body: { entryId: string; name: string }) => { calls.push(`create ${body.name}`); return thread(`${prefix}_${++next}`, body.name, body.entryId); },
    runOnThread: async (threadId: string) => { calls.push(`run ${threadId}`); return { id: `run_${threadId}` }; }
  };
  return { api: api as unknown as StudioClient, calls };
}

describe("a conversation this page created is shown at once", () => {
  it("Chat's and the rail's first message (createNamedThread) keep the server's answer", async () => {
    const { api, calls } = fakeApi("chat");
    const made = await createNamedThread(api, "support");
    expect(made.name).toBe("Chat 3");
    expect(createdThread(made.id)).toEqual(made);
    expect(calls).toEqual(["list", "create Chat 3"]);
  });

  it("a named run target and Home's first message keep the server's answer too", async () => {
    const { api } = fakeApi("named");
    const started = await startEntryRun(api, "support", { message: "Where is my order A-1003?" }, { kind: "new-thread", name: "Where is my order A-1003?" });
    expect(started.threadId).toBeDefined();
    expect(createdThread(started.threadId as string)?.name).toBe("Where is my order A-1003?");
    const home = await startConversation(fakeApi("home").api, "support", { message: "Hello" }, "Hello", "Thread 1");
    expect(createdThread(home.threadId)?.name).toBe("Hello");
  });

  it("the screen for a just-created thread is its agent's workspace before the page's own read is in, never loading", async () => {
    const { api } = fakeApi("seed");
    const made = await createNamedThread(api, "support");
    const read = shownRead(made.id, undefined);
    expect(read).toEqual({ id: made.id, thread: made });
    expect(screenOf(route(made.id), read, none)).toMatchObject({ kind: "graph", entryId: "support", thread: { id: made.id } });
    // Without the seed the same route is "loading", which is what mounted the workspace again.
    expect(screenOf(route(made.id), undefined, none)).toEqual({ kind: "loading" });
  });

  it("the page's own read wins once it is in; another thread waits for its read; a deleted one still says so", async () => {
    const { api } = fakeApi("own");
    const made = await createNamedThread(api, "support");
    const renamed = { id: made.id, thread: { ...made, name: "Renamed elsewhere", runCount: 1 } };
    expect(shownRead(made.id, renamed)).toBe(renamed);
    // A read for an earlier thread is not this one's: the seed is used, not the stale read.
    const stale = { id: "other", thread: thread("other", "Other") };
    expect(shownRead(made.id, stale)).toEqual({ id: made.id, thread: made });
    // A thread this page never created waits for its read.
    expect(shownRead("never_made", undefined)).toBeUndefined();
    expect(screenOf(route("never_made"), shownRead("never_made", undefined), none)).toEqual({ kind: "loading" });
    // No thread in the route: nothing is seeded.
    expect(shownRead(undefined, undefined)).toBeUndefined();
    // Deleted (here or elsewhere): the screen says so, seed or not.
    const gone = screenOf(route(made.id), shownRead(made.id, undefined), { ...none, removed: new Set([made.id]) });
    expect(gone).toMatchObject({ kind: "missing", deleted: true });
  });

  it("only the page's own creates are seeded: the created-thread lookup is the one passed in", () => {
    const seen: string[] = [];
    const lookup = (id: string) => { seen.push(id); return id === "t_mine" ? thread("t_mine", "Mine") : undefined; };
    expect(shownRead("t_mine", undefined, lookup)?.thread?.name).toBe("Mine");
    expect(shownRead("t_theirs", undefined, lookup)).toBeUndefined();
    expect(seen).toEqual(["t_mine", "t_theirs"]);
  });
});
