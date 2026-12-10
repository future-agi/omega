import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { agent, createOmega } from "./framework.js";
import * as core from "./index.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import { secretsCheck } from "./guardrails.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import {
  createGroupChat,
  GroupChatAllBidsFailedError,
  GroupChatSelectionError,
  type GroupChatOptions,
  type GroupChatState
} from "./group-chat.js";
import { maxMessages as stopAfter } from "./group-chat-termination.js";

// Deterministic local providers only: each reply depends on member id and turn.
function fixture(reply: (id: string, turn: number, request: ModelRequest) => unknown | Promise<unknown> =
  (id, turn) => ({ score: id === "a" ? 0.9 : 0.8, message: `${id}-${turn}` })) {
  const requests: { id: string; turn: number; input: { agentId: string; task: string; transcript: unknown[] }; text: string }[] = [];
  const provider: ModelProvider = {
    id: "group-chat-fixture", supports: ["text"],
    async generate(request) {
      const text = String(request.messages.filter((m) => m.role === "user").at(-1)?.content);
      const input = JSON.parse(text);
      const id = request.agent.id;
      requests.push({ id, turn: input.turn, input, text: JSON.stringify(request.messages) });
      const value = await reply(id, input.turn, request);
      return { content: typeof value === "string" ? value : JSON.stringify(value) };
    }
  };
  const agents = ["a", "b"].map((id) => agent({
    id, name: id, model: provider.id, instructions: "Bid to contribute.", tools: [], memory: false
  }));
  const app = createOmega({ agents, providers: [provider] });
  return { app, agents, providers: [provider], requests };
}

function memoryFixture() {
  const f = fixture();
  const memory = new InMemoryMemoryStore({ embedder: null });
  const provider = f.providers[0]!;
  const agents = ["a", "b"].map((id) => agent({
    id, name: id, model: provider.id, instructions: "Bid to contribute.", tools: [],
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true }
  }));
  const app = createOmega({ agents, providers: [provider], memory });
  return { app, generate: vi.spyOn(provider, "generate"), write: vi.spyOn(memory, "put") };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function promptly<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("group chat did not settle promptly")), 500);
    })]);
  } finally { clearTimeout(timer); }
}

describe("createGroupChat", () => {
  it("uses recency-adjusted scores and posts only winners to every member's next prompt", async () => {
    const f = fixture();
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 3, recencyPenalty: 0.2 }).run("Plan together");
    expect(result.stopReason).toBe("maxMessages");
    expect(result.transcript).toEqual([
      { agentId: "a", message: "a-1", score: 0.9, turn: 1 },
      { agentId: "b", message: "b-2", score: 0.8, turn: 2 },
      { agentId: "a", message: "a-3", score: 0.9, turn: 3 }
    ]);
    expect(result.bids).toHaveLength(3);
    expect(result.bids[1]?.bids[0]).toMatchObject({ status: "success", agentId: "a", score: 0.9, adjustedScore: 0.7 });
    for (const request of f.requests) {
      expect(request.input.task).toBe("Plan together");
      expect(request.input.agentId).toBe(request.id); // Identity must reach provider-facing messages, not just request.agent.
      expect(request.input.transcript).toEqual(result.transcript.slice(0, request.turn - 1));
      expect(request.text).not.toContain("b-1");
      expect(request.text).not.toContain("a-2");
    }
    expect(f.requests).toHaveLength(6);
  });

  it("starts bids concurrently and breaks ties by member order, not completion order", async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const f = fixture(async (id, turn) => {
      if (id === "a") await release.promise;
      else { started.resolve(); }
      return { score: 0.8, message: `${id}-${turn}` };
    });
    const pending = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run("task");
    try { await promptly(started.promise); } finally { release.resolve(); }
    expect((await pending).transcript[0]?.agentId).toBe("a");
  });

  it("supports agents plus providers and resets transcript/recency on each run", async () => {
    const f = fixture();
    const members = ["a", "b"];
    const chat = createGroupChat({ agents: f.agents, providers: f.providers, members, maxMessages: 2 });
    members.reverse(); // Caller mutation cannot change declaration order.
    const first = await chat.run("first");
    const second = await chat.run("second");
    expect(first.transcript.map((m) => m.agentId)).toEqual(["a", "b"]);
    expect(second.transcript).toEqual(first.transcript);
  });

  it("stops on the default raw-score lull before invoking a selector", async () => {
    const f = fixture(() => ({ score: 0.09, message: "not useful" }));
    const selectSpeaker = vi.fn(() => "a");
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 5, selectSpeaker }).run("task");
    expect(result).toMatchObject({ stopReason: "lull", transcript: [], bids: [{ turn: 1 }] });
    expect(result.bids[0]?.bids).toHaveLength(2);
    expect(selectSpeaker).not.toHaveBeenCalled();
  });

  it("uses raw scores for lull, accepts equality, and clamps adjusted scores at zero", async () => {
    const f = fixture(() => ({ score: 0.1, message: "useful" }));
    const result = await createGroupChat({ app: f.app, members: ["a"], maxMessages: 2, lullThreshold: 0.1, recencyPenalty: 0.5 }).run("task");
    expect(result.stopReason).toBe("maxMessages");
    expect(result.bids[1]?.bids[0]).toMatchObject({ score: 0.1, adjustedScore: 0 });
  });

  it("records a provider failure and skips that bidder without retries", async () => {
    const f = fixture((id) => { if (id === "a") throw new Error("a unavailable"); return { score: 0.6, message: "b wins" }; });
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run("task");
    expect(result.transcript[0]?.agentId).toBe("b");
    expect(result.bids[0]?.bids[0]).toMatchObject({ agentId: "a", status: "failed", error: expect.stringContaining("a unavailable") });
    expect(f.requests).toHaveLength(2);
  });

  it.each([false, true])("records unreadable failure diagnostics without escaping bid handling (all fail: %s)", async (allFail) => {
    const f = fixture();
    const runJson = f.app.runJson.bind(f.app);
    const failure = Object.defineProperty({}, "message", { get() { throw new Error("unreadable diagnostic"); } });
    vi.spyOn(f.app, "runJson").mockImplementation((agentId, input, options) => {
      if (allFail || agentId === "a") return Promise.reject(failure);
      return runJson(agentId, input, options);
    });
    const pending = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run("task");
    if (allFail) {
      await expect(pending).rejects.toBeInstanceOf(GroupChatAllBidsFailedError);
    } else {
      const result = await pending;
      expect(result.transcript[0]?.agentId).toBe("b");
      expect(result.bids[0]?.bids[0]).toEqual({ agentId: "a", status: "failed", error: "Group chat bid failed." });
    }
  });

  it.each(["not JSON", '{"score":2,"message":"bad"}', '{"score":-1,"message":"bad"}', '{"score":"0.8","message":"bad"}', '{"score":0.8}', '{"score":0.8,"message":4}'])("skips invalid structured bid %s", async (bad) => {
    const f = fixture((id) => id === "a" ? bad : { score: 0.5, message: "valid" });
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run("task");
    expect(result.transcript[0]?.agentId).toBe("b");
    expect(result.bids[0]?.bids[0]?.status).toBe("failed");
    expect(f.requests).toHaveLength(2); // runJson maxRepairs is zero for bidding.
  });

  it("throws a typed all-failed error retaining the turn, failures and prior transcript", async () => {
    const f = fixture((id, turn) => { if (turn === 2) throw new Error(`${id} failed`); return { score: 0.7, message: id }; });
    try {
      await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 3 }).run("task");
      expect.unreachable("all failed must throw");
    } catch (error) {
      expect(error).toBeInstanceOf(GroupChatAllBidsFailedError);
      expect(error).toMatchObject({ turn: 2, transcript: [{ agentId: "a" }], bids: [{ turn: 1 }, { turn: 2, bids: [{ status: "failed" }, { status: "failed" }] }] });
    }
  });

  it("allows an override to choose a successful low-scoring bidder", async () => {
    const f = fixture((id) => ({ score: id === "a" ? 0.9 : 0.01, message: id }));
    const selectSpeaker = vi.fn(() => "b");
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1, selectSpeaker }).run("task");
    expect(result.transcript[0]).toMatchObject({ agentId: "b", score: 0.01 });
    expect(selectSpeaker).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ adjustedScore: 0.9 })]), []);
  });

  it.each(["outside", "a"])("rejects selector choice %s when unknown or failed", async (choice) => {
    const f = fixture((id) => { if (id === "a") throw new Error("failed"); return { score: 0.8, message: id }; });
    await expect(createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1, selectSpeaker: () => choice }).run("task")).rejects.toBeInstanceOf(GroupChatSelectionError);
  });

  it("isolates callback mutations from selection, transcript and bid evidence", async () => {
    const f = fixture();
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2, selectSpeaker(bids, transcript) {
      const mutable = bids as unknown as { agentId: string; message: string; score: number }[];
      mutable[0]!.message = "forged";
      mutable[0]!.score = 0;
      mutable.reverse();
      (transcript as unknown as { message: string }[]).forEach((entry) => { entry.message = "forged"; });
      return "a";
    } }).run("task");
    expect(result.transcript.map((m) => m.message)).toEqual(["a-1", "a-2"]);
    expect(result.bids[0]?.bids[0]).toMatchObject({ agentId: "a", message: "a-1", score: 0.9 });
    expect(f.requests.filter((r) => r.turn === 2).every((r) => !r.text.includes("forged"))).toBe(true);
  });

  it("returns aborted without bids or provider calls for an already aborted signal", async () => {
    const f = fixture();
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2 }).run("task", { signal: AbortSignal.abort() });
    expect(result).toEqual({
      transcript: [], bids: [], stopReason: "aborted",
      state: { kind: "omega.group-chat", version: 1, members: ["a", "b"], tasks: [{ text: "task", beforeTurn: 1 }], transcript: [] }
    });
    expect(f.requests).toHaveLength(0);
  });

  it("aborts promptly even when providers ignore cancellation; late rejection cannot change the result", async () => {
    const started = deferred<void>();
    const late = deferred<unknown>();
    const controller = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const f = fixture(async (_id, _turn, request) => {
      signals.push(request.signal);
      if (signals.length === 2) started.resolve();
      return late.promise;
    });
    const pending = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2 }).run("task", { signal: controller.signal });
    try {
      await promptly(started.promise);
      controller.abort(new Error("cancelled"));
      const result = await promptly(pending);
      expect(result).toMatchObject({ stopReason: "aborted", transcript: [], bids: [{ turn: 1, bids: [{ status: "aborted" }, { status: "aborted" }] }] });
      expect(signals).toEqual([controller.signal, controller.signal]);
      const snapshot = JSON.stringify(result);
      late.reject(new Error("late failure"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(JSON.stringify(result)).toBe(snapshot);
    } finally { late.resolve({ score: 1, message: "late" }); }
  });

  it("keeps committed messages on abort between turns and never appends the cancelled winner", async () => {
    const controller = new AbortController();
    const f = fixture();
    let turns = 0;
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 4, selectSpeaker() {
      if (++turns === 2) controller.abort();
      return "a";
    } }).run("task", { signal: controller.signal });
    expect(result.stopReason).toBe("aborted");
    expect(result.transcript).toEqual([{ agentId: "a", score: 0.9, message: "a-1", turn: 1 }]);
  });

  it("propagates all tenancy IDs to every ordinary runtime run", async () => {
    const f = fixture();
    const runJson = vi.spyOn(f.app, "runJson");
    const runtimeRun = vi.spyOn(f.app.runtime, "run");
    const identity = { sessionId: "session", userId: "user", orgId: "org", workspaceId: "workspace" };
    await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2 }).run("task", identity);
    expect(runJson).toHaveBeenCalledTimes(4);
    expect(runtimeRun).toHaveBeenCalledTimes(4);
    for (const [, input] of runtimeRun.mock.calls) expect(input).toMatchObject(identity);
  });

  it.each(["userId", "orgId", "workspaceId"] as const)("rejects get-trap-only %s before any member bid, provider call or memory write", async (key) => {
    const f = memoryFixture();
    const runJson = vi.spyOn(f.app, "runJson");
    const identity = { sessionId: "session", userId: "user", orgId: "org", workspaceId: "workspace" };
    const target: Partial<typeof identity> = { ...identity };
    delete target[key];
    const options = new Proxy(target, {
      get(target, property, receiver) {
        return property === key ? identity[key] : Reflect.get(target, property, receiver);
      }
    });
    const pending = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run("task", options);
    await expect(pending).rejects.toBeInstanceOf(TypeError);
    await expect(pending).rejects.toThrow(`The run options object is a Proxy that answers "${key}" only through its get trap`);
    expect(runJson).not.toHaveBeenCalled();
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it("preserves descriptor-backed proxy tenancy IDs for every member run and memory write", async () => {
    const f = memoryFixture();
    const runJson = vi.spyOn(f.app, "runJson");
    const runtimeRun = vi.spyOn(f.app.runtime, "run");
    const identity = { sessionId: "session", userId: "user", orgId: "org", workspaceId: "workspace" };
    const options = new Proxy(identity, {
      get(target, property, receiver) {
        // Descriptors, not a conflicting get trap, supply the identity (including sessionId).
        return Object.hasOwn(target, property) ? "wrong-trap-id" : Reflect.get(target, property, receiver);
      }
    });
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2 }).run("task", options);
    expect(result.stopReason).toBe("maxMessages");
    expect(runJson).toHaveBeenCalledTimes(4);
    expect(runJson.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a", "b"]);
    for (const [, , options] of runJson.mock.calls) expect(options).toMatchObject(identity);
    expect(runtimeRun).toHaveBeenCalledTimes(4);
    for (const [, input] of runtimeRun.mock.calls) expect(input).toMatchObject(identity);
    expect(f.generate).toHaveBeenCalledTimes(4);
    expect(f.write).toHaveBeenCalled();
    for (const [record] of f.write.mock.calls) {
      expect(record).toMatchObject({ sessionId: identity.sessionId, ownerId: identity.userId, orgId: identity.orgId, workspaceId: identity.workspaceId });
    }
  });

  it("does not replay losing bids from an app thread store", async () => {
    const f = fixture();
    const threadStore = new InMemoryThreadStore();
    const app = createOmega({ agents: f.agents, providers: f.providers, threadStore });
    await createGroupChat({ app, members: ["a", "b"], maxMessages: 2 }).run("task", { sessionId: "shared" });
    expect(f.requests.filter((r) => r.turn === 2).every((r) => !r.text.includes("b-1"))).toBe(true);
  });

  it("treats guardrail refusals as failed bids through runJson, without bypassing checks", async () => {
    const provider: ModelProvider = { id: "guarded", supports: ["text"], generate: vi.fn(async (): Promise<ModelResponse> => ({ content: '{"score":1,"message":"unsafe"}' })) };
    const guarded = agent({ id: "a", name: "a", model: provider.id, memory: false, instructions: "Bid.", guardrails: [
      { id: "secrets", description: "No credentials", severity: "block", check: secretsCheck(), stages: ["input"] }
    ] });
    await expect(createGroupChat({ agents: [guarded], providers: [provider], members: ["a"], maxMessages: 1 }).run("key sk-" + "abcdefghijklmnopqrstuvwxyz012345")).rejects.toBeInstanceOf(GroupChatAllBidsFailedError);
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, 201, NaN, Infinity])("rejects invalid maxMessages %s", (maxMessages) => {
    expect(() => createGroupChat({ app: fixture().app, members: ["a"], maxMessages })).toThrow(/maxMessages/);
  });

  it.each([{ lullThreshold: -1 }, { lullThreshold: 1.1 }, { recencyPenalty: NaN }, { recencyPenalty: -0.1 }, { recencyPenalty: 1.1 }])("rejects invalid score options %j", (options) => {
    expect(() => createGroupChat({ app: fixture().app, members: ["a"], maxMessages: 1, ...options })).toThrow();
  });

  it.each([[], ["a", "a"], ["missing"], [""]].map((members) => ({ members })))("rejects invalid members $members", ({ members }) => {
    expect(() => createGroupChat({ app: fixture().app, members, maxMessages: 1 })).toThrow();
  });

  it("ignores Object.prototype.maxMessages instead of supplying a required limit", () => {
    const app = fixture().app;
    Object.defineProperty(Object.prototype, "maxMessages", { configurable: true, value: 1 });
    try {
      expect(() => createGroupChat({ app, members: ["a"] } as GroupChatOptions)).toThrow(/maxMessages/);
    } finally { Reflect.deleteProperty(Object.prototype, "maxMessages"); }
  });

  it("ignores polluted optional scoring, selector and tenancy fields", async () => {
    const f = fixture();
    const run = vi.spyOn(f.app.runtime, "run");
    const poisoned = { lullThreshold: 1, recencyPenalty: 0, selectSpeaker: () => "outside", userId: "intruder", orgId: "intruder", workspaceId: "intruder", sessionId: "intruder" };
    for (const [key, value] of Object.entries(poisoned)) Object.defineProperty(Object.prototype, key, { configurable: true, value, writable: true });
    try {
      const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2 }).run("task", {});
      expect(result.transcript.map((entry) => entry.agentId)).toEqual(["a", "b"]);
      for (const [, input] of run.mock.calls) {
        for (const key of ["userId", "orgId", "workspaceId", "sessionId"]) expect(Object.getOwnPropertyDescriptor(input, key)?.value).not.toBe("intruder");
      }
    } finally { for (const key of Object.keys(poisoned)) Reflect.deleteProperty(Object.prototype, key); }
  });

  describe("continueFrom", () => {
    const FIRST = "Draft the note.";
    const SECOND = "Shorten it to 20 words.";
    const stateOf = (value: unknown) => (value as { state: GroupChatState }).state;
    const inputOf = (request: { input: unknown }) => request.input as { turn: number; task: string; earlierTasks?: string[]; omittedMessages?: number; transcript: { agentId: string; message: string; turn: number }[] };
    const savedState = (count: number): GroupChatState => ({
      kind: "omega.group-chat", version: 1, members: ["a", "b"],
      tasks: [{ text: FIRST, beforeTurn: 1 }],
      transcript: Array.from({ length: count }, (_, i) => ({ agentId: i % 2 === 0 ? "a" : "b", message: `m${i + 1}`, score: 0.5, turn: i + 1 }))
    });

    it("continues from a previous run's state: bids see the earlier transcript and earlierTasks", async () => {
      const f = fixture();
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2 });
      const first = await chat.run(FIRST);
      const before = f.requests.length;
      const second = await chat.run(SECOND, { continueFrom: JSON.parse(JSON.stringify(stateOf(first))) });
      const bids = f.requests.slice(before).map(inputOf);
      expect(bids.map((input) => input.turn)).toEqual([3, 3, 4, 4]);
      for (const input of bids) {
        expect(input.task).toBe(SECOND);
        expect(input.earlierTasks).toEqual([FIRST]);
      }
      expect(bids[0]!.transcript.map((entry) => entry.message)).toEqual(["a-1", "b-2"]);
      expect(bids[2]!.transcript.map((entry) => entry.message)).toHaveLength(3);
      expect(second.transcript.map((entry) => entry.turn)).toEqual([3, 4]);
      expect(stateOf(second).transcript).toHaveLength(4);
      expect(stateOf(second).tasks).toEqual([{ text: FIRST, beforeTurn: 1 }, { text: SECOND, beforeTurn: 3 }]);
    });

    it("keeps the bid prompt shape unchanged when no continueFrom is given", async () => {
      const f = fixture();
      await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run(FIRST);
      expect(Object.keys(f.requests[0]!.input)).toEqual(["instruction", "agentId", "task", "turn", "transcript"]);
    });

    it("applies the recency penalty to the last saved speaker on the first continued turn", async () => {
      const f = fixture();
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 });
      const first = await chat.run(FIRST);
      expect(first.transcript[0]?.agentId).toBe("a");
      const second = await chat.run(SECOND, { continueFrom: stateOf(first) });
      expect(second.transcript[0]).toMatchObject({ agentId: "b", turn: 2 });
      expect(second.bids[0]?.bids[0]).toMatchObject({ agentId: "a", score: 0.9, adjustedScore: expect.closeTo(0.7, 5) });
    });

    it("evaluates terminateWhen over this run's messages only", async () => {
      const f = fixture();
      const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 5, terminateWhen: stopAfter(1) })
        .run(SECOND, { continueFrom: savedState(3) });
      expect(result.stopReason).toBe("condition");
      expect(result.transcript).toHaveLength(1);
      expect(result.transcript[0]?.turn).toBe(4);
      expect(stateOf(result).transcript).toHaveLength(4);
    });

    it("windows a long continued transcript to the last 200 messages with omittedMessages", async () => {
      const f = fixture();
      await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2 }).run(SECOND, { continueFrom: savedState(250) });
      const [firstBid, , laterBid] = f.requests.map(inputOf);
      expect(firstBid!.transcript).toHaveLength(200);
      expect(firstBid!.transcript[0]?.message).toBe("m51");
      expect(firstBid!.omittedMessages).toBe(50);
      expect(laterBid!.transcript).toHaveLength(200);
      expect(laterBid!.omittedMessages).toBe(51);
    });

    it("returns state on every stop reason and on GroupChatAllBidsFailedError", async () => {
      const f = fixture();
      const run = (options: Partial<GroupChatOptions> = {}, runOptions = {}) =>
        createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1, ...options } as GroupChatOptions).run(SECOND, { continueFrom: savedState(2), ...runOptions });
      const shape = (state: GroupChatState | undefined, messages: number) => {
        expect(state).toMatchObject({ kind: "omega.group-chat", version: 1, members: ["a", "b"] });
        expect(state?.tasks.at(-1)).toEqual({ text: SECOND, beforeTurn: 3 });
        expect(state?.transcript).toHaveLength(messages);
      };
      const done = await run();
      expect(done.stopReason).toBe("maxMessages");
      shape(done.state, 3);
      const condition = await run({ terminateWhen: stopAfter(1) });
      expect(condition.stopReason).toBe("condition");
      shape(condition.state, 3);
      const aborted = await run({}, { signal: AbortSignal.abort() });
      expect(aborted.stopReason).toBe("aborted");
      shape(aborted.state, 2);
      const quiet = fixture(() => ({ score: 0.01, message: "nothing" }));
      const lull = await createGroupChat({ app: quiet.app, members: ["a", "b"], maxMessages: 1 }).run(SECOND, { continueFrom: savedState(2) });
      expect(lull.stopReason).toBe("lull");
      shape(lull.state, 2);
      const broken = fixture(() => { throw new Error("down"); });
      const error = await createGroupChat({ app: broken.app, members: ["a", "b"], maxMessages: 1 }).run(SECOND, { continueFrom: savedState(2) })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GroupChatAllBidsFailedError);
      shape((error as GroupChatAllBidsFailedError).state, 2);
      // The state round-trips through JSON and continues.
      const again = await run({}, { continueFrom: JSON.parse(JSON.stringify(done.state)) });
      expect(again.transcript[0]?.turn).toBe(4);
    });

    it("refuses a state from a different team or with an invalid message before any bid", async () => {
      const f = fixture();
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 });
      const good = savedState(2);
      const message = good.transcript[0]!;
      const bad: unknown[] = [
        { ...good, members: ["b", "a"] }, { ...good, members: ["a"] }, { ...good, kind: "other" }, { ...good, version: 2 },
        { ...good, transcript: new Array(10_001).fill(message) }, { ...good, tasks: new Array(1_001).fill(good.tasks[0]) },
        { ...good, transcript: [{ ...message, agentId: "zed" }] },
        { ...good, transcript: [{ ...message, score: 1.5 }] }, { ...good, transcript: [{ ...message, score: Number.NaN }] },
        { ...good, transcript: [{ ...message, message: 7 }] }, { ...good, transcript: [{ ...message, turn: 0 }] },
        { ...good, transcript: [{ ...message, turn: 2 }, { ...message, turn: 1 }] },
        { ...good, tasks: [{ text: 1, beforeTurn: 1 }] },
        null, "state"
      ];
      for (const state of bad) {
        await expect(chat.run(SECOND, { continueFrom: state as GroupChatState })).rejects.toBeInstanceOf(TypeError);
      }
      await expect(chat.run(SECOND, { continueFrom: { ...good, members: ["b", "a"] } })).rejects.toThrow("This state belongs to a team of [b, a]; this team is [a, b]. Continue it with the team that produced it, or start a new conversation without continueFrom.");
      expect(f.requests).toHaveLength(0);
    });

    it("still sends history: [] with continueFrom, so a thread store replays nothing", async () => {
      const f = fixture();
      const threadStore = new InMemoryThreadStore();
      const app = createOmega({ agents: f.agents, providers: f.providers, threadStore });
      const chat = createGroupChat({ app, members: ["a", "b"], maxMessages: 1 });
      const first = await chat.run(FIRST, { sessionId: "shared" });
      expect(stateOf(first)).toBeDefined();
      const before = f.requests.length;
      await chat.run(SECOND, { sessionId: "shared", continueFrom: stateOf(first) });
      const sent = f.requests.slice(before);
      expect(sent).toHaveLength(2);
      for (const request of sent) {
        const messages = JSON.parse(request.text) as { role: string }[];
        expect(messages.filter((entry) => entry.role === "user")).toHaveLength(1);
        expect(messages.filter((entry) => entry.role === "assistant")).toHaveLength(0);
      }
    });

    // A guarded fixture: after `cap` bids every member goes quiet, so a run that should have been refused still ends.
    const capped = (cap: number) => { let bids = 0; return fixture((id, turn) => (++bids > cap ? { score: 0.01, message: "quiet" } : { score: id === "a" ? 0.9 : 0.8, message: `${id}-${turn}` })); };
    const withLastTurn = (turn: number): GroupChatState => ({ ...savedState(2), transcript: [{ agentId: "a", message: "m1", score: 0.5, turn: 1 }, { agentId: "b", message: "m2", score: 0.5, turn }] });

    it.each([
      ["2 ** 53", 2 ** 53], ["1e300", 1e300], ["Number.MAX_VALUE", Number.MAX_VALUE]
    ])("refuses a saved last turn of %s with a TypeError and calls no member", async (_name, turn) => {
      const f = capped(10);
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 3 });
      await expect(chat.run(SECOND, { continueFrom: withLastTurn(turn) })).rejects.toBeInstanceOf(TypeError);
      expect(f.requests).toHaveLength(0);
    });

    it("refuses equal turns, because turns strictly increase", async () => {
      const f = fixture();
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 });
      await expect(chat.run(SECOND, { continueFrom: withLastTurn(1) })).rejects.toBeInstanceOf(TypeError);
      expect(f.requests).toHaveLength(0);
    });

    const MAX = Number.MAX_SAFE_INTEGER;
    const PASS_BACK = "Pass the state a previous run returned, unchanged.";
    it.each([
      ["2 ** 53", 2 ** 53, `continueFrom.transcript[1].turn is 9007199254740992, which is not a safe integer (largest allowed ${MAX}). ${PASS_BACK}`],
      ["1e300", 1e300, `continueFrom.transcript[1].turn is 1e+300, which is not a safe integer (largest allowed ${MAX}). ${PASS_BACK}`],
      ["an equal turn", 1, `continueFrom.transcript[1].turn is 1, which does not rise above the previous turn 1. ${PASS_BACK}`],
      ["no room for maxMessages", MAX - 2, `continueFrom.transcript[1].turn is ${MAX - 2}, which leaves no room for 3 more messages (largest allowed ${MAX - 3}). Start a new conversation without continueFrom.`]
    ])("names the field, the value and the rule when a saved turn is refused: %s", async (_name, turn, message) => {
      const f = capped(10);
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 3 });
      const error = await chat.run(SECOND, { continueFrom: withLastTurn(turn) }).catch((caught: unknown) => caught);
      const ContinueFromStateError = (core as Record<string, unknown>)["ContinueFromStateError"] as (new (...args: never[]) => TypeError & { code: string; path: string }) | undefined;
      expect(typeof ContinueFromStateError).toBe("function");
      expect(error).toBeInstanceOf(TypeError);
      expect(error).toBeInstanceOf(ContinueFromStateError);
      expect((error as Error).message).toBe(message);
      expect((error as { code?: string }).code).toBe("invalid_continue_state");
      expect((error as { path?: string }).path).toBe("continueFrom.transcript[1].turn");
      expect(f.requests).toHaveLength(0);
    });

    it("names the field, the value and the rule when a saved task's beforeTurn is refused", async () => {
      const f = fixture();
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 });
      const good = savedState(2);
      const task = good.tasks[0]!;
      const cases: Array<[GroupChatState, string]> = [
        [{ ...good, tasks: [{ ...task, beforeTurn: 1.5 }] }, `continueFrom.tasks[0].beforeTurn is 1.5, which is not a safe integer (largest allowed ${MAX}). ${PASS_BACK}`],
        [{ ...good, tasks: [{ ...task, beforeTurn: 2 }, { ...task, beforeTurn: 1 }] }, `continueFrom.tasks[1].beforeTurn is 1, which is below the previous beforeTurn 2. ${PASS_BACK}`]
      ];
      for (const [state, message] of cases) await expect(chat.run(SECOND, { continueFrom: state })).rejects.toThrow(message);
      expect(f.requests).toHaveLength(0);
    });

    it("refuses a last turn without room for maxMessages more, and accepts the largest one that has room", async () => {
      const f = capped(20);
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 3 });
      await expect(chat.run(SECOND, { continueFrom: withLastTurn(Number.MAX_SAFE_INTEGER - 3 + 1) })).rejects.toBeInstanceOf(TypeError);
      expect(f.requests).toHaveLength(0);
      const result = await chat.run(SECOND, { continueFrom: withLastTurn(Number.MAX_SAFE_INTEGER - 3) });
      expect(result.transcript.map((entry) => entry.turn)).toEqual([Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]);
    });

    it("stops a healthy continued chat with no terminateWhen after exactly maxMessages member messages", async () => {
      const f = fixture();
      const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 3 }).run(SECOND, { continueFrom: savedState(4) });
      expect(result.stopReason).toBe("maxMessages");
      expect(result.transcript.map((entry) => entry.turn)).toEqual([5, 6, 7]);
      expect(f.requests).toHaveLength(6);
    });

    it("sends only the last 20 earlier tasks, oldest first", async () => {
      const f = fixture();
      const state = { ...savedState(2), tasks: Array.from({ length: 25 }, (_, i) => ({ text: `task ${i + 1}`, beforeTurn: 1 })) };
      await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run(SECOND, { continueFrom: state });
      const tasks = inputOf(f.requests[0]!).earlierTasks!;
      expect(tasks).toHaveLength(20);
      expect(tasks[0]).toBe("task 6");
      expect(tasks.at(-1)).toBe("task 25");
    });

    it("gives selectSpeaker the saved messages as well as this run's", async () => {
      const f = fixture();
      let seen: readonly { message: string }[] = [];
      const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1, selectSpeaker: (_bids, transcript) => { seen = transcript; return "b"; } })
        .run(SECOND, { continueFrom: savedState(3) });
      expect(seen.map((entry) => entry.message)).toEqual(["m1", "m2", "m3"]);
      expect(result.transcript[0]?.agentId).toBe("b");
    });

    it("loads exactly 10 000 messages and 1 000 tasks, and refuses one more of either", async () => {
      const f = capped(4);
      const chat = createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 });
      const message = { agentId: "a", message: "m", score: 0.5 };
      const full = { ...savedState(0), transcript: Array.from({ length: 10_000 }, (_, i) => ({ ...message, turn: i + 1 })) };
      await expect(chat.run(SECOND, { continueFrom: full })).resolves.toMatchObject({ stopReason: "maxMessages" });
      await expect(chat.run(SECOND, { continueFrom: { ...full, transcript: [...full.transcript, { ...message, turn: 10_001 }] } })).rejects.toBeInstanceOf(TypeError);
      const tasks = Array.from({ length: 1_000 }, (_, i) => ({ text: `t${i}`, beforeTurn: 1 }));
      await expect(chat.run(SECOND, { continueFrom: { ...savedState(2), tasks } })).resolves.toMatchObject({ stopReason: "maxMessages" });
      await expect(chat.run(SECOND, { continueFrom: { ...savedState(2), tasks: [...tasks, tasks[0]!] } })).rejects.toBeInstanceOf(TypeError);
    });

    it("ignores an inherited continueFrom on the run options", async () => {
      const f = fixture();
      Object.defineProperty(Object.prototype, "continueFrom", { value: savedState(2), configurable: true });
      try {
        const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run(SECOND);
        expect(result.transcript[0]?.turn).toBe(1);
        expect(inputOf(f.requests[0]!).earlierTasks).toBeUndefined();
      } finally {
        delete (Object.prototype as unknown as Record<string, unknown>).continueFrom;
      }
    });
  });
});

describe("speaker routing", () => {
  const find = (core as unknown as Record<string, unknown>).findGroupChatMentions as ((text: string, members: readonly string[]) => string[]) | undefined;
  type Reply = (id: string, turn: number, request: ModelRequest) => unknown | Promise<unknown>;
  function fixture3(reply: Reply) {
    const requests: { id: string; turn: number; input: unknown }[] = [];
    const provider: ModelProvider = {
      id: "group-chat-fixture-3", supports: ["text"],
      async generate(request) {
        const input = JSON.parse(String(request.messages.filter((m) => m.role === "user").at(-1)?.content));
        requests.push({ id: request.agent.id, turn: input.turn, input });
        const value = await reply(request.agent.id, input.turn, request);
        return { content: typeof value === "string" ? value : JSON.stringify(value) };
      }
    };
    const agents = ["a", "b", "c"].map((id) => agent({
      id, name: id, model: provider.id, instructions: "Bid to contribute.", tools: [], memory: false
    }));
    return { app: createOmega({ agents, providers: [provider] }), requests };
  }
  const opts = (base: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...base, ...extra }) as unknown as GroupChatOptions;
  // Scores by member; a member listed in `failing` throws instead of bidding.
  const scored = (scores: Record<string, number>, messages: Record<string, string> = {}, failing: readonly string[] = []): Reply =>
    (id, turn) => {
      if (failing.includes(id)) throw new Error(`${id} unavailable`);
      return { score: scores[id] ?? 0, message: messages[id] ?? `${id}-${turn}` };
    };
  const speakers = (result: { transcript: readonly { agentId: string }[] }) => result.transcript.map((entry) => entry.agentId);
  const savedFrom = (agentId: string, message: string): GroupChatState => ({
    kind: "omega.group-chat", version: 1, members: ["a", "b"],
    tasks: [{ text: "earlier", beforeTurn: 1 }],
    transcript: [{ agentId, message, score: 0.5, turn: 1 }]
  });

  it("round-robin gives each member a turn in declaration order whatever the scores", async () => {
    const f = fixture3(scored({ a: 0.9, b: 0.2, c: 0.3 }));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b", "c"], maxMessages: 4, recencyPenalty: 0 }, { speakerStrategy: "round-robin" })).run("start");
    expect(speakers(result)).toEqual(["a", "b", "c", "a"]);
  });

  it("round-robin passes over a member whose bid failed", async () => {
    const f = fixture3(scored({ a: 0.9, c: 0.3 }, {}, ["b"]));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b", "c"], maxMessages: 2, recencyPenalty: 0 }, { speakerStrategy: "round-robin" })).run("start");
    expect(speakers(result)).toEqual(["a", "c"]);
    expect(result.bids[1]?.bids[1]?.status).toBe("failed");
  });

  it("round-robin continues after the last saved speaker", async () => {
    const f = fixture(scored({ a: 0.9, b: 0.2 }));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b"], maxMessages: 1, recencyPenalty: 0 }, { speakerStrategy: "round-robin" }))
      .run("go on", { continueFrom: savedFrom("a", "first") });
    expect(speakers(result)).toEqual(["b"]);
  });

  it("a mention in the task picks the first speaker", async () => {
    const f = fixture3(scored({ a: 0.9, b: 0.2, c: 0.3 }));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b", "c"], maxMessages: 1, recencyPenalty: 0 }, { mentionRouting: true })).run("@c please start");
    expect(speakers(result)).toEqual(["c"]);
  });

  it("a mention in the last message picks the next speaker", async () => {
    const f = fixture3(scored({ a: 0.9, b: 0.2, c: 0.3 }, { a: "ask @b" }));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b", "c"], maxMessages: 2, recencyPenalty: 0 }, { mentionRouting: true })).run("start");
    expect(speakers(result)).toEqual(["a", "b"]);
  });

  it("skips a self-mention and a failed mentioned bidder, then falls back to the strategy", async () => {
    const f = fixture3(scored({ a: 0.9, b: 0.2 }, { a: "@a @c" }, ["c"]));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b", "c"], maxMessages: 2, recencyPenalty: 0 }, { mentionRouting: true, speakerStrategy: "round-robin" })).run("start");
    expect(speakers(result)).toEqual(["a", "b"]);
  });

  it("tries the next mentioned member when the first one's bid failed", async () => {
    const f = fixture3(scored({ a: 0.9, b: 0.2 }, {}, ["c"]));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b", "c"], maxMessages: 1, recencyPenalty: 0 }, { mentionRouting: true })).run("@c @b go");
    expect(speakers(result)).toEqual(["b"]);
  });

  it("reads the task, not the last saved message, on the first turn of a continued run", async () => {
    const chat = (scores: Record<string, number>) => createGroupChat(opts({ app: fixture(scored(scores)).app, members: ["a", "b"], maxMessages: 1, recencyPenalty: 0 }, { mentionRouting: true }));
    // The task's mention wins over the saved message's.
    expect(speakers(await chat({ a: 0.9, b: 0.2 }).run("@a next", { continueFrom: savedFrom("b", "@b") }))).toEqual(["a"]);
    // A task without a mention leaves the pick to the bids, whatever the saved message names.
    expect(speakers(await chat({ a: 0.2, b: 0.9 }).run("go", { continueFrom: savedFrom("a", "@a") }))).toEqual(["b"]);
    expect(speakers(await chat({ a: 0.9, b: 0.2 }).run("go", { continueFrom: savedFrom("a", "@b") }))).toEqual(["a"]);
    // The task has no author, so a mention of the last saved speaker still routes.
    expect(speakers(await chat({ a: 0.9, b: 0.2 }).run("@b again", { continueFrom: savedFrom("b", "done") }))).toEqual(["b"]);
  });

  it("finds mentions by whole id, longest first, without emails or case folding", () => {
    expect(typeof find).toBe("function");
    expect(find!("@anna and @ann.", ["ann", "anna"])).toEqual(["anna", "ann"]);
    expect(find!("mail a@b.com", ["b"])).toEqual([]);
    expect(find!("@b-team", ["b", "b-team"])).toEqual(["b-team"]);
    expect(find!("@B", ["b"])).toEqual([]);
    expect(find!("@a @a @b", ["a", "b"])).toEqual(["a", "b"]);
    expect(find!("@x", ["a"])).toEqual([]);
    expect(find!("@a.b", ["a", "a.b"])).toEqual(["a.b"]);
  });

  it("refuses an unknown strategy, a non-boolean mentionRouting and a selector combined with either", () => {
    const base = { app: fixture().app, members: ["a", "b"], maxMessages: 1 };
    const selectSpeaker = () => "a";
    expect(() => createGroupChat(opts(base, { speakerStrategy: "random" }))).toThrow(TypeError);
    expect(() => createGroupChat(opts(base, { speakerStrategy: "random" }))).toThrow(/speakerStrategy/);
    expect(() => createGroupChat(opts(base, { mentionRouting: "yes" }))).toThrow(TypeError);
    expect(() => createGroupChat(opts(base, { mentionRouting: "yes" }))).toThrow(/mentionRouting/);
    expect(() => createGroupChat(opts(base, { selectSpeaker, speakerStrategy: "bid" }))).toThrow(TypeError);
    expect(() => createGroupChat(opts(base, { selectSpeaker, speakerStrategy: "bid" }))).toThrow(/cannot be combined/);
    expect(() => createGroupChat(opts(base, { selectSpeaker, mentionRouting: true }))).toThrow(TypeError);
    expect(() => createGroupChat(opts(base, { selectSpeaker, mentionRouting: true }))).toThrow(/cannot be combined/);
  });

  it("ignores @ names when mentionRouting is off", async () => {
    const f = fixture(scored({ a: 0.9, b: 0.2 }, { a: "over to @b" }));
    const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2, recencyPenalty: 0 }).run("start");
    expect(speakers(result)).toEqual(["a", "a"]);
  });

  it("lull ends the chat before a mention routes it", async () => {
    const f = fixture3(scored({ a: 0.05, b: 0.05, c: 0.05 }));
    const result = await createGroupChat(opts({ app: f.app, members: ["a", "b", "c"], maxMessages: 3 }, { mentionRouting: true })).run("@b");
    expect(result.stopReason).toBe("lull");
    expect(result.transcript).toEqual([]);
  });

  it("ignores inherited speakerStrategy and mentionRouting", async () => {
    const f = fixture(scored({ a: 0.9, b: 0.2 }));
    const polluted = { speakerStrategy: "round-robin", mentionRouting: true };
    for (const [key, value] of Object.entries(polluted)) Object.defineProperty(Object.prototype, key, { configurable: true, value, writable: true });
    try {
      const result = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 2, recencyPenalty: 0 }).run("@b");
      expect(speakers(result)).toEqual(["a", "a"]);
    } finally { for (const key of Object.keys(polluted)) Reflect.deleteProperty(Object.prototype, key); }
  });

  it("sends the same bid prompt with routing on", async () => {
    const turnOne = async (extra: Record<string, unknown>) => {
      const f = fixture(scored({ a: 0.9, b: 0.2 }));
      await createGroupChat(opts({ app: f.app, members: ["a", "b"], maxMessages: 1 }, extra)).run("@b start");
      return Object.fromEntries(f.requests.filter((request) => request.turn === 1).map((request) => [request.id, request.input]));
    };
    const plain = await turnOne({});
    const routed = await turnOne({ mentionRouting: true, speakerStrategy: "round-robin" });
    expect(Object.keys(plain).sort()).toEqual(["a", "b"]);
    expect(routed).toEqual(plain);
  });

  it("returns a state the chat without routing continues", async () => {
    const f = fixture(scored({ a: 0.9, b: 0.2 }));
    const first = await createGroupChat(opts({ app: f.app, members: ["a", "b"], maxMessages: 2 }, { mentionRouting: true })).run("@b start");
    const second = await createGroupChat({ app: f.app, members: ["a", "b"], maxMessages: 1 }).run("more", { continueFrom: first.state });
    expect(second.state.kind).toBe("omega.group-chat");
    expect(second.transcript).toHaveLength(1);
  });
});
