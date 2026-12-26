/**
 * Whoever deletes a chat expects that nothing of it reaches the model again: what memory kept of it goes with it, in every window,
 * also when an answer was still under way. What the person had saved on purpose stays.
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DurableRunStore,
  FileMemoryStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type MemoryRecord,
  type MemoryStore,
  type Message,
  recordActionEpisode,
  saveProceduralPlaybook,
} from "@omega/core";
import {
  besideTheTurns,
  brainWithoutDeletedChats,
  chatIsDeleted,
  chatMemoryLines,
  type ForgottenChat,
  forgetChat,
  forgetDeletedChats,
  forgetDeletedChatsLater,
  forgetsTurnsOfDeletedChats,
  isOfDeletedChat,
  memoryLeftNotice,
  memoryWorkBegins,
  pastTurnsWithoutDeletedChats,
  withoutDeletedChats,
} from "./deleted-chat-memory.js";
import { savedOnPurpose } from "./memory-operator.js";
import { createChatRunActivityLedger } from "./run-activity-ledger.js";
import {
  adoptSavedTranscript,
  dropWhatWasDeleted,
  followDeletion,
  persistBackgroundArtifacts,
  persistBackgroundTaskRecords,
  persistTranscriptToRecord,
  resolveSessionRecord,
  saveTranscriptsOnClose,
  updateSessionMetadata,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { type BrainProvenanceSource, createNullBrain } from "../society/brain.js";
import { createFileBrain } from "../society/brain-store.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTexts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";
import type { ChatTrajectoryRecord, TrajectDbBridge } from "./trajectdb-bridge.js";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";

afterEach(cleanSessionSaveFixtures);

const CHAT = "chat-0a1b2c3d-0000-4000-8000-000000000001";
const OTHER = "chat-0a1b2c3d-0000-4000-8000-000000000002";
const PROJECT = "proj";
/** A busy machine can need long for what is there at once on an idle one. */
const LONG_WAIT = 20_000;
type NewRecord = Parameters<MemoryStore["put"]>[0];
const said = (content: string, sessionId = CHAT, more: Partial<NewRecord> = {}): NewRecord => ({
  scope: "session",
  sessionId,
  agentId: "omega-chat",
  content,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { runId: "run" },
  ...more,
});
const noted = (
  content: string,
  sessionId: string | null = CHAT,
  more: Partial<NewRecord> = {},
): NewRecord => ({
  scope: "workspace",
  workspaceId: PROJECT,
  agentId: "omega-chat",
  content,
  tags: ["living-memory:episode"],
  importance: 0.3,
  metadata: sessionId === null ? {} : { sessionId },
  ...more,
});
const texts = async (memory: MemoryStore) =>
  (await memory.list()).map(({ content }) => content).sort();
const soon = () => new Date(Date.now() + 60_000).toISOString();
const chat = (sessionId = CHAT, userId?: string) => ({ sessionId, projectId: PROJECT, userId });

describe("what goes with a deleted chat", () => {
  it("is what was said and noted in it and what was made of that, and nothing else", async () => {
    const memory = new InMemoryMemoryStore();
    const message = await memory.put(said("a message"));
    await memory.put(noted("a task"));
    await memory.put(noted("a task of a user", CHAT, { scope: "user", ownerId: "anna" }));
    await memory.put(
      noted("a summary of several", null, { metadata: { consolidatedFrom: [message.id] } }),
    );
    await memory.put(noted("asked for", CHAT, { tags: ["user-fact"] }));
    await memory.put(
      noted("chosen by the model", CHAT, {
        tags: ["user-fact"],
        metadata: { sessionId: CHAT, origin: "assistant-remember-tool" },
      }),
    );
    await memory.put(noted("always so", CHAT, { tags: ["convention", "learned"] }));
    await memory.put(said("another chat", OTHER));
    await memory.put(noted("no chat", null));
    const kept = ["always so", "another chat", "asked for", "chosen by the model", "no chat"];
    expect(await forgetChat(memory, chat(), soon())).toEqual({
      erased: 4,
      going: 0,
      left: 0,
      copies: [],
      asked: 1,
      others: 2,
    });
    expect(await texts(memory)).toEqual(kept);
    expect(await forgetChat(memory, chat(), soon())).toMatchObject({ erased: 0, left: 0 });
  });

  it("a playbook made of its tasks goes too, also one that names the user", async () => {
    const memory = new InMemoryMemoryStore();
    const anna = { workspaceId: PROJECT, agentId: "omega-chat", ownerId: "anna", strict: false };
    const task = (episodeId: string, sessionId: string) =>
      recordActionEpisode(memory, anna, {
        episodeId,
        sessionId,
        goal: `do ${episodeId}`,
        outcome: "success",
        actions: [{ tool: "file_write", status: "ok", argsSummary: "a.txt", durationMs: 5 }],
      });
    await task("its-task", CHAT);
    await task("other-task", OTHER);
    for (const from of ["its-task", "other-task"])
      await saveProceduralPlaybook(memory, anna, {
        id: from,
        slug: from,
        title: `playbook of ${from}`,
        description: from,
        triggerConditions: [from],
        steps: ["write"],
        pitfallsToAvoid: [],
        verificationChecks: ["read"],
        provenanceEpisodeIds: [from],
        tags: [],
        status: "promoted",
        version: 1,
        confidence: 0.9,
        fingerprint: from,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      } as unknown as Parameters<typeof saveProceduralPlaybook>[2]);
    expect(await forgetChat(memory, chat(CHAT, "anna"), soon())).toMatchObject({ erased: 2 });
    const left = JSON.stringify(await memory.list());
    expect(left).not.toContain("its-task");
    expect(left).toContain("playbook of other-task");
  });

  it("with a name that is not of one chat alone: only what names no other project or user", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put(noted("mine", "main"));
    await memory.put(said("mine too", "main", { ownerId: "anna" }));
    await memory.put(noted("another project", "main", { workspaceId: "elsewhere" }));
    await memory.put(noted("another user", "main", { ownerId: "ben" }));
    await forgetChat(memory, chat("main", "anna"), soon());
    expect(await texts(memory)).toEqual(["another project", "another user"]);
  });

  it("is what is older than the deletion: the chat can have gone on in another window", async () => {
    const memory = new InMemoryMemoryStore();
    const old = await memory.put(said("before"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const after = await memory.put(said("after"));
    expect(after.createdAt > old.createdAt).toBe(true);
    await forgetChat(memory, chat(), old.createdAt);
    expect(await texts(memory)).toEqual(["after"]);
  });

  it("a long erase goes on by itself, and until its end the chat is given nothing of it", async () => {
    let next = (): void => undefined;
    class Slow extends InMemoryMemoryStore {
      override async delete(...given: Parameters<InMemoryMemoryStore["delete"]>): Promise<boolean> {
        await new Promise<void>((resolve) => (next = resolve));
        return super.delete(...given);
      }
    }
    const inner = new Slow();
    const memory = withoutDeletedChats(inner);
    for (const text of ["one", "two", "three"]) await memory.put(said(text));
    await memory.put(said("another chat", OTHER));
    const ends: number[] = [];
    const deletedAt = soon();
    const first = await forgetChat(memory, chat(), deletedAt, 20, (end) => ends.push(end.erased));
    expect(first).toMatchObject({ erased: 0, going: 3, left: 0 });
    expect(await texts(inner)).toHaveLength(4);
    expect(await texts(memory)).toEqual(["another chat"]);
    const found = await memory.search({
      text: "one two three another chat",
      scopes: ["session"],
      sessionId: CHAT,
    });
    expect(found.map(({ record }) => record.content)).not.toContain("one");
    next();
    await vi.waitFor(async () => expect(await texts(inner)).toHaveLength(3), LONG_WAIT);
    // Asked again, it does not begin once more.
    expect(await forgetChat(memory, chat(), deletedAt, 0)).toMatchObject({ erased: 1, going: 2 });
    const timer = setInterval(() => next(), 5);
    await vi.waitFor(() => expect(ends).toEqual([3]), LONG_WAIT);
    clearInterval(timer);
    expect(await texts(inner)).toEqual(["another chat"]);
  });

  it("an erase that is cut off leaves nothing for good: first what was made of the chat, then what a late answer left", async () => {
    const order: string[] = [];
    class Noted extends InMemoryMemoryStore {
      override async delete(...given: Parameters<InMemoryMemoryStore["delete"]>): Promise<boolean> {
        const record = (await this.list()).find(({ id }) => id === given[0]);
        if (record !== undefined) order.push(record.content);
        return super.delete(...given);
      }
    }
    const memory = withoutDeletedChats(new Noted());
    memoryWorkBegins(memory);
    await memory.put(said("one"));
    const yes = await memory.put(said("yes"));
    await memory.put(noted("a lesson", null, { metadata: { consolidatedFrom: [yes.id] } }));
    const deletedAt = new Date().toISOString(); // the other window deletes the chat, and this one still answers
    await vi.waitFor(() => expect(new Date().toISOString() > deletedAt).toBe(true));
    await memory.put(said("yes")); // the same text goes together, so the lesson has to be gone before it
    chatIsDeleted(memory, CHAT);
    expect(await forgetChat(memory, chat(), deletedAt)).toMatchObject({ erased: 4, left: 0 });
    expect(order).toEqual(["a lesson", "yes", "yes", "one"]);
  });

  it("what another window took out meanwhile is no failure", async () => {
    class Shared extends InMemoryMemoryStore {
      override async delete(...given: Parameters<InMemoryMemoryStore["delete"]>): Promise<boolean> {
        await super.delete(...given);
        return false; // the other one was first
      }
    }
    const memory = new Shared();
    await memory.put(said("one"));
    expect(await forgetChat(memory, chat(), soon())).toMatchObject({ erased: 1, left: 0 });
  });

  it("what cannot be erased, or not be read, is said", async () => {
    class Stuck extends InMemoryMemoryStore {
      override async delete(): Promise<boolean> {
        throw new Error("the disk is full");
      }
    }
    const stuck = new Stuck();
    await stuck.put(said("one"));
    await stuck.put(said("two"));
    expect(await forgetChat(stuck, chat(), soon())).toMatchObject({
      erased: 0,
      left: 2,
      reason: "the disk is full",
    });
    class Unreadable extends InMemoryMemoryStore {
      override async list(): Promise<MemoryRecord[]> {
        throw new Error("no such drive");
      }
    }
    expect(await forgetChat(new Unreadable(), chat(), soon())).toMatchObject({
      left: undefined,
      reason: "no such drive",
    });
  });
});

describe("an answer under way when the chat is deleted", () => {
  it("adds nothing to memory any more; the next turn does", async () => {
    const inner = new InMemoryMemoryStore();
    const memory = withoutDeletedChats(inner);
    memoryWorkBegins(memory);
    await memory.put(said("the question"));
    chatIsDeleted(memory, CHAT);
    const put = vi.spyOn(inner, "put");
    const returned = await memory.put(said("the late answer"));
    expect(put).not.toHaveBeenCalled(); // not for a moment on the disk
    expect(returned).toMatchObject({ content: "the late answer", id: expect.any(String) });
    await memory.put(noted("a late task"));
    await memory.put(noted("saved on purpose", CHAT, { tags: ["user-fact"] }));
    await memory.put(said("in another chat", OTHER));
    expect(isOfDeletedChat(memory, CHAT)).toBe(true);
    await forgetChat(memory, chat(), soon());
    expect(await texts(inner)).toEqual(["in another chat", "saved on purpose"]);
    memoryWorkBegins(memory);
    expect(isOfDeletedChat(memory, CHAT)).toBe(false);
    await memory.put(said("a new question"));
    expect(await texts(inner)).toContain("a new question");
  });

  it("a late question does not take the place of the same words of another chat", async () => {
    const memory = withoutDeletedChats(new InMemoryMemoryStore());
    const note = (sessionId: string) =>
      checkpointCompletedTurn({
        history: [],
        sessionStore: new InMemoryDurableRunStore(),
        sessionRecordId: "none",
        memory,
        agentId: "omega-chat",
        projectId: PROJECT,
        sessionId,
        runId: "run",
        transcriptUserContent: "paint it blue",
        userInputForMemory: "paint it blue",
        assistantContent: "done",
      });
    memoryWorkBegins(memory);
    expect(await note(OTHER)).toMatchObject({ memoryRecorded: true });
    chatIsDeleted(memory, CHAT);
    expect(await note(CHAT)).toMatchObject({ memoryRecorded: false, memorySkipped: true });
    // A note takes the older ones with the same words out, so one that is not kept may not do that.
    expect((await memory.list()).map(({ metadata }) => metadata?.sessionId)).toEqual([OTHER]);
  });

  it("also what it wrote after another window had deleted the chat goes, once this window learns of it", async () => {
    const memory = withoutDeletedChats(new InMemoryMemoryStore());
    memoryWorkBegins(memory);
    await memory.put(said("an earlier turn"));
    memoryWorkBegins(memory);
    const deletedAt = new Date(Date.now() - 60_000).toISOString();
    await memory.put(said("the late answer"));
    chatIsDeleted(memory, CHAT);
    // It could not be taken out at first; meanwhile the chat goes on.
    memoryWorkBegins(memory);
    await memory.put(said("the next turn"));
    await forgetChat(memory, chat(), deletedAt);
    // The earlier turn is newer than the deletion too, so it was written by a turn that began after it.
    expect(await texts(memory)).toEqual(["an earlier turn", "the next turn"]);
  });

  it("a write that began before the deletion and ends after it is taken back", async () => {
    let finish = (): void => undefined;
    class Slow extends InMemoryMemoryStore {
      override async put(record: NewRecord): Promise<MemoryRecord> {
        await new Promise<void>((resolve) => (finish = resolve));
        return super.put(record);
      }
    }
    const inner = new Slow();
    const memory = withoutDeletedChats(inner);
    memoryWorkBegins(memory);
    const write = memory.put(said("the answer"));
    chatIsDeleted(memory, CHAT);
    memoryWorkBegins(memory);
    finish();
    await write;
    expect(await texts(inner)).toEqual([]);
  });

  it("work beside the turns, such as a background task, stays one of the deleted chat in later turns", async () => {
    const memory = withoutDeletedChats(new InMemoryMemoryStore());
    memoryWorkBegins(memory);
    let deleted = (): void => undefined;
    const isDeleted = new Promise<void>((resolve) => (deleted = resolve));
    const task = besideTheTurns(memory, async () => {
      await memory.put(said("before"));
      await isDeleted;
      await memory.put(said("the task's late answer"));
    });
    chatIsDeleted(memory, CHAT);
    memoryWorkBegins(memory);
    deleted();
    await task;
    await besideTheTurns(memory, () => memory.put(said("a task of the new chat")));
    // The first one was still being written when the chat was deleted.
    expect(await texts(memory)).toEqual(["a task of the new chat"]);
  });

  it("what the window itself remembers of its turns goes at once, and again before the next turn", () => {
    const memory = withoutDeletedChats(new InMemoryMemoryStore());
    const forget = vi.fn();
    forgetsTurnsOfDeletedChats(memory, forget);
    memoryWorkBegins(memory);
    expect(forget).toHaveBeenCalledTimes(0);
    chatIsDeleted(memory, CHAT);
    expect(forget).toHaveBeenCalledTimes(1);
    memoryWorkBegins(memory); // the answer that was under way has left its own meanwhile
    memoryWorkBegins(memory);
    expect(forget).toHaveBeenCalledTimes(2);
  });

  it("the list of turns that the model can ask for has none of the requests before the deletion", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "the secret plan is blue");
    ledger.settleTurn({ state: "failed", error: "blue" });
    ledger.beginTurn(2, "good morning");
    expect(JSON.stringify(ledger.snapshot())).toContain("blue");
    ledger.forgetRequests();
    expect(JSON.stringify(ledger.snapshot())).not.toContain("blue");
    expect(JSON.stringify(ledger.snapshot())).toContain("good morning");
  });

  it("is no past turn that a later chat recalls", async () => {
    const memory = new InMemoryMemoryStore();
    const recorded: string[] = [];
    const bridge = {
      recordTurn: async (turn: { readonly goal: string }) => {
        recorded.push(turn.goal);
        return turn as unknown as ChatTrajectoryRecord;
      },
    } as unknown as TrajectDbBridge;
    let look = async (): Promise<void> => undefined;
    const turns = pastTurnsWithoutDeletedChats(bridge, memory, () => look());
    const turn = (goal: string) =>
      turns.recordTurn({ goal, sessionId: CHAT } as Parameters<TrajectDbBridge["recordTurn"]>[0]);
    memoryWorkBegins(memory);
    await turn("one");
    look = async () => chatIsDeleted(memory, CHAT); // another window has deleted it meanwhile
    const late = turn("two");
    await expect(late).rejects.toThrow("was deleted");
    memoryWorkBegins(memory);
    look = async () => undefined;
    await turn("three");
    expect(recorded).toEqual(["one", "three"]);
  });
});

describe("what Omega's teams learned in a deleted chat", () => {
  it("goes too, and a team that is still at work adds nothing", async () => {
    const dir = sessionWorkspace();
    const memory = new InMemoryMemoryStore();
    let look = async (): Promise<void> => undefined;
    const brain = brainWithoutDeletedChats(createFileBrain(dir, true), memory, "/one", () =>
      look(),
    );
    const learn = (
      insight: string,
      sessionId = CHAT,
      source: BrainProvenanceSource = "society-chat",
    ) =>
      brain.contribute({
        goal: "the plan",
        artifact: insight,
        insight,
        executionVerified: false,
        provenance: { source, sessionId },
      });
    const known = async () => [...(await brain.recall({ text: "the plan", limit: 9 })).insights];
    expect(await forgetChat(memory, chat(), soon())).toMatchObject({ erased: 0, left: 0 });
    memoryWorkBegins(memory);
    await learn("the plan is blue");
    await learn("the plan of another chat", OTHER);
    await learn("the plan as the person saved it", CHAT, "assistant-remember-tool");
    look = async () => chatIsDeleted(memory, CHAT);
    expect(await learn("the plan is blue, late")).toMatchObject({ written: false });
    look = async () => undefined;
    expect(await forgetChat(memory, chat(), soon())).toMatchObject({ erased: 1, left: 0 });
    expect((await known()).sort()).toEqual([
      "the plan as the person saved it",
      "the plan of another chat",
    ]);
    memoryWorkBegins(memory);
    expect(await learn("the new plan")).toMatchObject({ written: true });
    // A fact that is forgotten goes from there by its words, whoever learned it.
    expect(await brain.forgetFacts!(["The plan of  another chat"])).toBe(1);
    expect((await known()).sort()).toEqual(["the new plan", "the plan as the person saved it"]);
  });

  it("in a chat with a name such as main: only what says that it is of this folder", async () => {
    const dir = sessionWorkspace();
    const inFolder = (folder: string) => {
      const memory = new InMemoryMemoryStore();
      const file = createFileBrain(dir, true);
      return {
        memory,
        brain: brainWithoutDeletedChats(file, memory, folder, async () => undefined),
      };
    };
    const [one, two] = [inFolder("/one"), inFolder("/two")];
    const learned = (insight: string) => ({
      goal: "ship the page",
      artifact: insight,
      insight,
      executionVerified: false,
      provenance: { source: "society-chat" as const, sessionId: "main" },
    });
    await one.brain.contribute(learned("ship the page with rsync"));
    await two.brain.contribute(learned("ship the page with docker"));
    await createFileBrain(dir, true).contribute(learned("ship the page by hand")); // an earlier version
    expect(await forgetChat(one.memory, chat("main"), soon())).toMatchObject({
      erased: 1,
      left: 0,
      unclear: { count: 1, file: path.join(dir, "insights-brain.json") },
    });
    const known = (await two.brain.recall({ text: "ship the page", limit: 9 })).insights;
    expect([...known].sort()).toEqual(["ship the page by hand", "ship the page with docker"]);
  });

  it("when that cannot be changed, the receipt says that something is left", async () => {
    const memory = new InMemoryMemoryStore();
    const brain = createNullBrain();
    const stuck = { ...brain, forgetChat: () => Promise.reject(new Error("locked")) };
    brainWithoutDeletedChats(stuck, memory, "/one", async () => undefined);
    await memory.put(said("a message"));
    expect(await forgetChat(memory, chat(), soon())).toMatchObject({ erased: 1, left: 1 });
  });
});

describe("the receipt", () => {
  const nothing: ForgottenChat = {
    erased: 0,
    going: 0,
    left: 0,
    copies: [],
    asked: 0,
    others: 0,
  };
  const says = (part: Partial<ForgottenChat>) =>
    chatMemoryLines({ ...nothing, ...part })
      .slice(1)
      .map((line) => line.trim());

  it("says what went, what stays, and what could not be taken out", () => {
    expect(chatMemoryLines(nothing)[0]).toBe(
      "  /history is now empty for this session. Files were not deleted.",
    );
    expect(says({ erased: 9 })).toEqual(["The chat and what memory had kept of it are gone."]);
    expect(says({ erased: 9, asked: 2 })).toEqual([
      "The chat and what memory had kept of it are gone. 2 things you asked Omega to remember are still there; /memory shows them.",
    ]);
    expect(says({ asked: 1, others: 1 })[0]).toContain(
      "gone. 1 thing you asked Omega to remember and 1 thing Omega learned in it are still there; /memory shows them.",
    );
    expect(says({ erased: 17, going: 193 })).toEqual([
      "The chat is gone, and memory gives nothing of it any more. Of the 210 things it had kept, 17 are erased; the others follow by themselves. Only another chat that is already open in this folder can still be given them until then. If you close Omega before that is done, the next chat in this folder goes on with it.",
    ]);
    expect(says({ erased: 3, left: 1, reason: "the disk is full" })).toEqual([
      "The chat is gone, but 1 thing that memory had kept of it is still stored (the disk is full). Type /delete confirm again to take it out.",
    ]);
    expect(says({ left: undefined, reason: "no such drive" })[0]).toContain(
      "but memory could not be read (no such drive), so Omega can still know parts of it.",
    );
    expect(
      says({ copies: ["A copy still holds it."], unclear: { count: 1, file: "/b/i.json" } }),
    ).toEqual([
      "The chat and what memory had kept of it are gone.",
      "A copy still holds it.",
      "1 thing that Omega's teams learned in a chat with this name stays, because /b/i.json does not say in which folder that was.",
    ]);
  });

  it("when a long erase has ended badly, the chat says so later", () => {
    expect(memoryLeftNotice({ ...nothing, left: 2, reason: "the disk is full" })).toBe(
      "2 of the things that memory had kept of the deleted chat could not be taken out (the disk is full), so Omega can still know parts of it. The next chat in this folder tries again.",
    );
  });
});

describe("a window that learns of the deletion", () => {
  /** A saved chat that this window holds, and what it asks memory to forget. */
  const held = async (came: "gone" | "going" | "left" = "gone") => {
    const file = path.join(sessionWorkspace(), "sessions.json");
    const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    const store = new ChatSessionStoreV2(file);
    const { id } = await resolveSessionRecord(store, agent, CHAT, PROJECT, undefined);
    adoptSavedTranscript(store, (await store.get(id))!);
    const history: Message[] = [{ role: "user", content: "hello" }];
    const forget = vi.fn(async () => came);
    followDeletion(store, history, () => undefined, forget);
    await persistTranscriptToRecord(store, id, history);
    const deletedAt = "2026-12-25T00:00:00.000Z";
    const deleteElsewhere = () =>
      persistTranscriptToRecord(new ChatSessionStoreV2(file), id, [], undefined, {
        replace: true,
        deletedAt,
      });
    const news = { sessionId: CHAT, deletedAt, isNews: true };
    return { store, id, history, forget, deleteElsewhere, news };
  };

  it("by a save lets memory forget the chat", async () => {
    const { store, id, history, forget, deleteElsewhere, news } = await held();
    await deleteElsewhere();
    history.push({ role: "assistant", content: "late" });
    await persistTranscriptToRecord(store, id, history);
    expect(forget.mock.calls).toEqual([[news]]);
    await dropWhatWasDeleted(store, id);
    expect(forget).toHaveBeenCalledTimes(1); // once is enough when all of it went
  });

  it("by its last look at the end, too", async () => {
    const { store, forget, deleteElsewhere, news } = await held();
    await deleteElsewhere();
    await saveTranscriptsOnClose(store);
    expect(forget.mock.calls).toEqual([[news]]);
  });

  it("asks again before each turn as long as something is left", async () => {
    const { store, id, forget, deleteElsewhere, news } = await held("left");
    await deleteElsewhere();
    await dropWhatWasDeleted(store, id);
    await dropWhatWasDeleted(store, id);
    expect(forget.mock.calls).toEqual([[news], [{ ...news, isNews: false }]]);
  });
});

describe("chats that were deleted before", () => {
  it("are taken out of memory after the start, also what an erase that was cut off has left", async () => {
    const workspace = sessionWorkspace();
    const file = path.join(workspace, "sessions.json");
    const sessions = new ChatSessionStoreV2(file);
    const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    const memory = new InMemoryMemoryStore();
    const gone = "chat-0a1b2c3d-0000-4000-8000-00000000000";
    const chats = {
      [`${gone}3`]: { isDeleted: true, turns: 0 },
      [`${gone}4`]: { isDeleted: true, turns: 1 },
      [`${gone}5`]: { isDeleted: false, turns: 0 },
      [CHAT]: { isDeleted: true, turns: 0 },
    };
    for (const [sessionId, { isDeleted, turns }] of Object.entries(chats)) {
      const record = await resolveSessionRecord(sessions, agent, sessionId, PROJECT, undefined);
      const transcript = turns === 0 ? [] : [{ role: "user" as const, content: "hello" }];
      await persistTranscriptToRecord(sessions, record.id, transcript);
      if (isDeleted)
        await updateSessionMetadata(sessions, record.id, { deletedAt: "2026-01-01T00:00:00.000Z" });
      await memory.put(said(`of ${sessionId.at(-1)}`, sessionId));
      await memory.put(noted(`saved in ${sessionId.at(-1)}`, sessionId, { tags: ["user-fact"] }));
    }
    const own = { projectId: PROJECT, sessionId: () => CHAT };
    await forgetDeletedChats(memory, sessions, own);
    expect(await texts(memory)).toEqual([
      "of 1",
      "of 4",
      "of 5",
      "saved in 1",
      "saved in 3",
      "saved in 4",
      "saved in 5",
    ]);
    await forgetDeletedChats(new InMemoryMemoryStore(), {} as DurableRunStore, own);
  });

  it("are kept from the chat that opens next, from its first message on", async () => {
    const workspace = sessionWorkspace();
    const line = ["--session", CHAT];
    const secret = ["the secret plan is blue", "/exit"];
    const other = () => new InMemoryMemoryStore(); // an earlier version left the memory as it was
    const open = () => new FileMemoryStore(path.join(workspace, "chat-memory.json"));
    const model = () => new ScriptedModel(() => "fine");
    await runLineChat(workspace, model(), secret, line, open());
    await runLineChat(workspace, model(), ["/delete confirm", "/exit"], line, other());
    const ask = ["what is the secret plan?", "/exit"];
    const knows = model();
    await runLineChat(workspace, knows, ask, ["--session", OTHER], other());
    expect(JSON.stringify(knows.requests)).not.toContain("blue"); // no other way than the memory
    const next = model();
    await runLineChat(workspace, next, ask, ["--session", OTHER], open());
    expect(next.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(next.requests)).not.toContain("blue");
  }, 120_000);

  it("are kept from a team too", async () => {
    const memory = new InMemoryMemoryStore();
    const { sessions, own } = await deletedChat(memory);
    const learned = { goal: "the plan", artifact: "blue", insight: "the plan is blue" };
    const file = createFileBrain(sessionWorkspace(), true);
    const provenance = { source: "society-chat" as const, sessionId: OTHER };
    await file.contribute({ ...learned, executionVerified: false, provenance });
    expect((await file.recall({ text: "the plan" })).insights).toHaveLength(1);
    const brain = brainWithoutDeletedChats(file, memory, "/one", async () => undefined);
    forgetDeletedChatsLater(memory, sessions, own);
    expect((await brain.recall({ text: "the plan" })).insights).toEqual([]);
  });

  /** A memory with one record of a chat that was deleted before. */
  const deletedChat = async (memory: MemoryStore) => {
    const sessions = new ChatSessionStoreV2(path.join(sessionWorkspace(), "sessions.json"));
    const agent = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    const { id } = await resolveSessionRecord(sessions, agent, OTHER, PROJECT, undefined);
    await updateSessionMetadata(sessions, id, { deletedAt: "2026-01-01T00:00:00.000Z" });
    await memory.put(said("the plan is blue", OTHER));
    return { sessions, own: { projectId: PROJECT, sessionId: () => CHAT } };
  };

  it("are hidden before the first read is answered, and taken out later", async () => {
    const inner = new InMemoryMemoryStore();
    const memory = withoutDeletedChats(inner);
    const { sessions, own } = await deletedChat(memory);
    await memory.put(said("another chat"));
    forgetDeletedChatsLater(memory, sessions, own);
    const [listed, found] = await Promise.all([
      memory.list(),
      memory.search({ text: "the plan is blue", scopes: ["session"], sessionId: OTHER }),
    ]);
    expect(listed.map(({ content }) => content)).toEqual(["another chat"]);
    expect(found).toEqual([]);
    expect(await inner.list()).toHaveLength(2);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      memoryWorkBegins(memory);
      vi.advanceTimersByTime(5_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(async () => expect(await texts(inner)).toEqual(["another chat"]), LONG_WAIT);
  });

  it("are taken out some time after the first turn or command, once, and not while a chat is only open", async () => {
    vi.useFakeTimers();
    try {
      const memory = new InMemoryMemoryStore();
      await memory.put(said("a message", OTHER));
      const listSessionIndexEntries = vi.fn(async () => []);
      const sessions = { listSessionIndexEntries } as unknown as DurableRunStore;
      const own = { projectId: PROJECT, sessionId: () => CHAT };
      forgetDeletedChatsLater(memory, sessions, own);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(listSessionIndexEntries).not.toHaveBeenCalled();
      memoryWorkBegins(memory);
      expect(listSessionIndexEntries).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      memoryWorkBegins(memory);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(listSessionIndexEntries).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("/delete confirm", () => {
  const echo = () =>
    new ScriptedModel(({ messages }) => `reply to ${String(messages.at(-1)?.content)}`);
  /** One memory file for all windows, each with a store of its own, as processes have it. */
  const openMemory = (workspace: string) =>
    new FileMemoryStore(path.join(workspace, "chat-memory.json"));
  /** The place in the last request where the model is told `word`. */
  const told = (model: ScriptedModel, word: string) =>
    new RegExp(`.{0,90}${word}.{0,90}`, "su").exec(JSON.stringify(model.requests.at(-1)))?.[0];
  const words = async (workspace: string) =>
    (await openMemory(workspace).list()).map((record) => ({
      text: record.content,
      isSaved: savedOnPurpose(record),
    }));

  /**
   * Types `lines`, and closes the chat when memory has nothing of the secret any more: after 1.5 s an erase goes on by itself, and
   * on a busy machine it needs longer.
   */
  const untilGone = async function* (workspace: string, lines: readonly string[]) {
    for (const line of lines) yield `${line}\n`;
    await vi.waitFor(
      async () => expect(JSON.stringify(await words(workspace))).not.toContain("blue"),
      LONG_WAIT,
    );
    yield "/exit\n";
  };

  it("takes the chat out of memory in line mode, and says what stays", async () => {
    const workspace = sessionWorkspace();
    const { out } = await runLineChat(
      workspace,
      echo(),
      untilGone(workspace, [
        "the secret plan is blue",
        "/remember we ship on Friday",
        "/delete confirm",
      ]),
      ["--session", CHAT],
      openMemory(workspace),
    );
    // The first on an idle machine, the second when the erase takes longer; the receipt has a test of its own.
    expect(out).toMatch(/what memory had kept of it are gone\.|gives nothing of it any more\./u);
    expect(out).toContain(" 1 thing you asked Omega to remember is still there; /memory shows it.");
    expect(await words(workspace)).toEqual([{ text: "we ship on Friday", isSaved: true }]);
    const model = echo();
    await runLineChat(workspace, model, ["what is the plan?"], [], openMemory(workspace));
    expect(JSON.stringify(model.requests)).not.toContain("blue");
  }, 120_000);

  it("the plans of teams go too; background tasks stay, and the receipt says so", async () => {
    const workspace = sessionWorkspace();
    const line = ["--session", CHAT];
    await runLineChat(workspace, echo(), ["hello", "/exit"], line, openMemory(workspace));
    const file = path.join(workspace, ".omega", "chat-sessions.json");
    const store = new ChatSessionStoreV2(file);
    const { id } = (await store.findBySessionId(CHAT))!;
    const plan = {
      id: "receipt-1",
      protocol: "omega-chat-task-tree-receipt/v0",
      tool: "dispatch_task_tree",
      createdAt: "2026-07-02T00:00:00.000Z",
      turn: 1,
      runId: "run-1",
      task: "paint the plan blue",
      nodeCount: 1,
      receipt: {
        protocol: "omega-chat-task-dispatch/v0",
        planProtocol: "omega-chat-task-plan/v0",
        mode: "tree",
        task: "paint the plan blue",
        nodes: [{ id: "n", title: "n", objective: "blue", role: "coder", lane: "coder" }],
      },
    };
    await updateSessionMetadata(store, id, { taskTreeReceipts: [plan] });
    await persistBackgroundTaskRecords(store, id, [
      {
        id: "bg-1",
        target: "explore",
        task: "look into the blue plan",
        status: "done",
        startedAt: "2026-07-02T00:00:00.000Z",
        carriedTurns: 0,
        result: "it is blue",
      },
    ]);
    await persistBackgroundArtifacts(store, id, [
      {
        id: "artifact-bg-1", // what the task made: no second task
        taskId: "bg-1",
        agent: "explore",
        scope: "read-only",
        task: "look into the blue plan",
        result: "it is blue",
        createdAt: "2026-07-02T00:00:00.000Z",
        carriedTurns: 0,
      },
    ]);
    // The model reads the plans with a tool of its own, before the deletion and after it.
    const reads = new ScriptedModel((_request, call) =>
      call % 2 === 0
        ? "done"
        : {
            content: "",
            toolCalls: [{ id: `read-${call}`, name: "task_tree_receipts", arguments: {} }],
          },
    );
    const plansInFile = async () =>
      JSON.stringify((await new ChatSessionStoreV2(file).get(id))?.metadata?.taskTreeReceipts);
    const lines = async function* () {
      yield "/remember my shoe is red\n";
      yield "/forget shoe --yes\n"; // takes a fact, and no plan: the team's work could not go on without it
      yield "which plans?\n";
      await vi.waitFor(() => expect(savedTexts(workspace, CHAT)).toContain("done"), LONG_WAIT);
      expect(await plansInFile()).toContain("paint the plan blue");
      yield "/delete confirm\n";
      yield "and now?\n";
      yield "/exit\n";
    };
    const { out } = await runLineChat(workspace, reads, lines(), line, openMemory(workspace));
    const answers = [1, 3].map((index) =>
      String(reads.requests[index]?.messages.filter(({ role }) => role === "tool").at(-1)?.content),
    );
    expect(answers[0]).toContain("paint the plan blue");
    expect(answers[1]).toContain("task-tree"); // it did answer
    expect(answers[1]).not.toContain("blue");
    expect(out).toContain(
      "1 background task of this chat stays, with what it was asked and what it answers; /tasks shows it.",
    );
    const saved = JSON.stringify(await store.get(id));
    expect(saved).not.toContain("paint the plan blue");
    expect(saved).toContain("look into the blue plan");
  }, 120_000);

  it("the receipt for a script says how much went", async () => {
    const workspace = sessionWorkspace();
    const { out } = await runLineChat(
      workspace,
      echo(),
      ["the secret plan is blue", "/delete confirm --json", "/delete confirm --json", "/exit"],
      ["--session", CHAT],
      openMemory(workspace),
    );
    const receipts = out
      .split("\n")
      .filter((line) => line.includes('"delete"'))
      .map((line) => (JSON.parse(line) as { delete: Record<string, unknown> }).delete);
    expect(receipts).toMatchObject([
      { ok: true, memoryPreserved: false, memory: { left: 0, savedOnPurpose: 0 } },
      { ok: true, memoryPreserved: true, memory: { erased: 0, left: 0, savedOnPurpose: 0 } },
    ]);
    expect((receipts[0]!.memory as { erased: number }).erased).toBeGreaterThan(0);
  }, 120_000);

  it("in line mode: what an answer wrote goes when the other window has deleted the chat, and the next turn is kept", async () => {
    const workspace = sessionWorkspace();
    const line = ["--session", CHAT];
    let answer = (_text: string): void => undefined;
    let asked = 0;
    const slow = new ScriptedModel(() => {
      asked += 1;
      return asked === 1 ? new Promise<string>((resolve) => (answer = resolve)) : "hello";
    });
    const chat = runLineChat(
      workspace,
      slow,
      untilGone(workspace, ["the secret plan is blue", "good morning"]),
      line,
      openMemory(workspace),
    );
    await vi.waitFor(() => expect(asked).toBe(1), LONG_WAIT);
    await runLineChat(workspace, echo(), ["/delete confirm"], line, openMemory(workspace));
    answer("I keep in mind that the plan is blue.");
    await chat;
    const kept = (await words(workspace)).map(({ text }) => text);
    expect(kept.join()).not.toContain("blue");
    expect(kept).toContain("good morning");
  }, 60_000);

  it("in one window reaches what the other one wrote of an answer that was under way", async () => {
    const workspace = sessionWorkspace();
    await runLineChat(
      workspace,
      echo(),
      ["the secret plan is blue", "/exit"],
      ["--session", CHAT],
      openMemory(workspace),
    );
    let answer = (_text: string): void => undefined;
    let asked = 0;
    const slow = new ScriptedModel(() => {
      asked += 1;
      return asked === 1 ? new Promise<string>((resolve) => (answer = resolve)) : "hello";
    });
    const second = await openWindow(workspace, slow, ["--session", CHAT], openMemory(workspace));
    const late = second.ask("what is the secret plan?");
    await vi.waitFor(() => expect(asked).toBe(1), LONG_WAIT);
    await runLineChat(
      workspace,
      echo(),
      ["/delete confirm", "/exit"],
      ["--session", CHAT],
      openMemory(workspace),
    );
    answer("The secret plan is blue.");
    await late;
    await vi.waitFor(
      () => expect(printed(second.seen)).toContain("deleted in another window"),
      LONG_WAIT,
    );
    await vi.waitFor(async () => expect(await words(workspace)).toEqual([]), LONG_WAIT);
    expect(printed(second.seen)).toContain("and memory gives nothing of them any more");
    await second.ask("good morning");
    await vi.waitFor(
      () => expect(savedTexts(workspace, CHAT)).toEqual(["good morning", "hello"]),
      LONG_WAIT,
    );
    expect(told(slow, "blue")).toBeUndefined();
    await vi.waitFor(
      async () =>
        expect((await words(workspace)).map(({ text }) => text)).toEqual(["good morning", "hello"]),
      LONG_WAIT,
    );
  }, 60_000);

  it("in the full screen while the answer is under way: the answer leaves nothing", async () => {
    const workspace = sessionWorkspace();
    let answer = (_text: string): void => undefined;
    let asked = 0;
    const slow = new ScriptedModel(() => {
      asked += 1;
      return new Promise<string>((resolve) => (answer = resolve));
    });
    const window = await openWindow(workspace, slow, ["--session", CHAT], openMemory(workspace));
    const late = window.ask("the secret plan is blue");
    await vi.waitFor(() => expect(asked).toBe(1), LONG_WAIT);
    await window.controller.dispatchSlash!("/delete confirm");
    answer("I keep in mind that the secret plan is blue.");
    await late;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await vi.waitFor(async () => expect(await words(workspace)).toEqual([]), LONG_WAIT);
    const next = window.ask("good morning");
    await vi.waitFor(() => expect(asked).toBe(2), LONG_WAIT);
    answer("Good morning!");
    await next;
    expect(told(slow, "blue")).toBeUndefined();
  }, 120_000);

  it("a chat that was deleted by an earlier version is taken out of memory when it is opened again", async () => {
    const workspace = sessionWorkspace();
    const line = ["--session", CHAT];
    await runLineChat(
      workspace,
      echo(),
      ["the secret plan is blue", "/exit"],
      line,
      openMemory(workspace),
    );
    // An earlier version did not touch the memory: here it is another one.
    await runLineChat(workspace, echo(), ["/delete confirm", "/exit"], line);
    expect(JSON.stringify(await words(workspace))).toContain("blue");
    await runLineChat(
      workspace,
      echo(),
      untilGone(workspace, ["good morning"]),
      ["--session", CHAT],
      openMemory(workspace),
    );
    expect((await words(workspace)).map(({ text }) => text).join()).not.toContain("blue");
  }, 120_000);
});
