import { describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { ModelRequest, ModelResponse } from "./types.js";
import { AuctionSwarmError, AUCTION_SWARM_MAX_PLAN_CHARS, createAuctionSwarm } from "./auction-swarm.js";

// Deterministic, local function providers only: no external/model evidence.
type Reply = ModelResponse | string | Error | Promise<ModelResponse | string | Error>;
function fixture(ids: readonly string[], respond: (id: string, bid: boolean, request: ModelRequest) => Reply) {
  const calls: { id: string; bid: boolean; request: ModelRequest }[] = [];
  const app = createOmega({
    agents: ids.map((id) => agent({ id, name: id, instructions: `Instructions for ${id}`, model: id, sandbox: { mode: "none" } })),
    providers: ids.map((id) => ({ id, supports: ["text" as const], async generate(request: ModelRequest): Promise<ModelResponse> {
      const bid = userText(request).includes("Bid for the task");
      calls.push({ id, bid, request });
      const reply = await respond(id, bid, request);
      if (reply instanceof Error) throw reply;
      return typeof reply === "string" ? { content: reply } : reply;
    } }))
  });
  return { app, calls };
}
function userText(request: ModelRequest): string {
  return String(request.messages.filter((message) => message.role === "user").at(-1)?.content);
}
const bid = (value: Record<string, unknown>) => JSON.stringify(value);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("createAuctionSwarm", () => {
  describe("validation at creation", () => {
    const { app } = fixture(["a", "b", "c"], () => "unused");
    it.each([
      ["no bidders", { bidders: [] }, RangeError, /1\.\.32 bidders/],
      ["33 bidders", { bidders: Array.from({ length: 33 }, (_, i) => `x${i}`) }, RangeError, /1\.\.32 bidders/],
      ["a non-array", { bidders: "a" }, RangeError, /1\.\.32 bidders/],
      ["a duplicate", { bidders: ["a", "a"] }, TypeError, /distinct/],
      ["a blank id", { bidders: [" "] }, TypeError, /non-empty strings/],
      ["an unregistered bidder", { bidders: ["a", "ghost"] }, Error, /ghost/],
      ["a reserve above 1", { bidders: ["a"], reserve: 1.5 }, RangeError, /reserve/],
      ["a NaN reserve", { bidders: ["a"], reserve: Number.NaN }, RangeError, /reserve/],
      ["a blank fallback", { bidders: ["a"], fallback: "" }, TypeError, /non-empty strings/],
      ["an unregistered fallback", { bidders: ["a"], fallback: "ghost" }, Error, /ghost/],
      ["a non-function score", { bidders: ["a"], score: 1 }, TypeError, /score/],
      ["a zero concurrency", { bidders: ["a"], concurrency: 0 }, RangeError, /concurrency/],
      ["a fractional concurrency", { bidders: ["a"], concurrency: 1.5 }, RangeError, /concurrency/]
    ] as const)("refuses %s", (_name, options, type, message) => {
      const create = () => createAuctionSwarm(app, options as never);
      expect(create).toThrow(type);
      expect(create).toThrow(message);
    });

    it("refuses an app without run, runJson and getAgent", () => {
      expect(() => createAuctionSwarm({} as never, { bidders: ["a"] })).toThrow(/app with getAgent, run and runJson/);
      expect(() => createAuctionSwarm(null as never, { bidders: ["a"] })).toThrow(TypeError);
    });

    it("refuses a native app whose runtime has a constructor journal before any provider runs", () => {
      const generate = vi.fn(async () => ({ content: "must not run" }));
      const journaled = createOmega({
        agents: [agent({ id: "a", name: "a", instructions: "a", model: "local", sandbox: { mode: "none" } })],
        providers: [{ id: "local", supports: ["text"], generate }],
        journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "shared-app-journal" }
      });
      expect(() => createAuctionSwarm(journaled, { bidders: ["a"] })).toThrow(/constructor journal/);
      expect(generate).not.toHaveBeenCalled();
    });

    it("copies the bidders when created", async () => {
      const f = fixture(["a", "b"], (id, isBid) => (isBid ? bid({ confidence: id === "a" ? 0.4 : 0.9 }) : `${id} did it`));
      const bidders = ["a"];
      const swarm = createAuctionSwarm(f.app, { bidders });
      bidders.push("b");
      const result = await swarm.run("task");
      expect(result.bids.map((entry) => entry.agentId)).toEqual(["a"]);
      expect(result.winner).toBe("a");
    });
  });

  describe("award order and tie-breaks", () => {
    it("applies completionContract only to the winning run, never to a bid (a bid is not the task; lens #5644 P2)", async () => {
      const f = fixture(["a", "b"], (id, isBid) => isBid ? bid({ confidence: id === "b" ? 0.9 : 0.1 }) : `${id} answer`);
      const runJson = vi.spyOn(f.app, "runJson");
      const run = vi.spyOn(f.app, "run");
      const contract = { requiredOutputs: [], maxContinuations: 0 };
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b"] }).run("Write the report.", { completionContract: contract });
      expect(result.winner).toBe("b");
      expect(runJson).toHaveBeenCalledTimes(2);
      for (const call of runJson.mock.calls) expect(Object.hasOwn(call[2] as object, "completionContract")).toBe(false);
      const award = run.mock.calls.filter((call) => call[1] === "Write the report.");
      expect(award).toHaveLength(1);
      expect(award[0]![2]).toMatchObject({ completionContract: contract });
    });

    it("asks every bidder with runJson, then runs the task on the highest confidence", async () => {
      const f = fixture(["a", "b", "c"], (id, isBid) => {
        if (!isBid) return `${id} answer`;
        return bid({ a: { confidence: 0.3 }, b: { confidence: 0.8, estimate: 5, plan: "use b" }, c: { confidence: 0.5 } }[id]!);
      });
      const runJson = vi.spyOn(f.app, "runJson");
      const run = vi.spyOn(f.app, "run");
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b", "c"] }).run("Write the report.");
      expect(runJson).toHaveBeenCalledTimes(3);
      for (const call of runJson.mock.calls) expect(call[2]).toMatchObject({ maxRepairs: 0, maxHandoffs: 0 });
      expect(run.mock.calls.filter((call) => call[1] === "Write the report.")).toHaveLength(1);
      expect(result.winner).toBe("b");
      expect(result.fallback).toBe(false);
      expect(result.text).toBe("b answer");
      expect(result.output.content).toBe("b answer");
      expect(result.bids).toEqual([
        { agentId: "a", confidence: 0.3, score: 0.3 },
        { agentId: "b", confidence: 0.8, estimate: 5, plan: "use b", score: 0.8 },
        { agentId: "c", confidence: 0.5, score: 0.5 }
      ]);
      expect(result.failures).toEqual([]);
      const bidPrompt = userText(f.calls.find((call) => call.bid)!.request);
      expect(bidPrompt).toContain('"task":"Write the report."');
      expect(f.calls.filter((call) => !call.bid).map((call) => [call.id, userText(call.request)])).toEqual([["b", "Write the report."]]);
    });

    it("breaks a score tie by the lower estimate, then by declaration order", async () => {
      const bids: Record<string, Record<string, unknown>> = {
        a: { confidence: 0.7 }, b: { confidence: 0.7, estimate: 9 }, c: { confidence: 0.7, estimate: 3 }, d: { confidence: 0.7, estimate: 3 }
      };
      const f = fixture(["a", "b", "c", "d"], (id, isBid) => (isBid ? bid(bids[id]!) : `${id} answer`));
      expect((await createAuctionSwarm(f.app, { bidders: ["a", "b", "c", "d"] }).run("t")).winner).toBe("c");
      expect((await createAuctionSwarm(f.app, { bidders: ["d", "c", "b", "a"] }).run("t")).winner).toBe("d");
      expect((await createAuctionSwarm(f.app, { bidders: ["a", "b"] }).run("t")).winner).toBe("b");
      bids.b = { confidence: 0.7 };
      expect((await createAuctionSwarm(f.app, { bidders: ["b", "a"] }).run("t")).winner).toBe("b");
    });

    it("uses a custom score with the same tie-breaks and records it on each bid", async () => {
      const bids: Record<string, Record<string, unknown>> = {
        a: { confidence: 0.9, estimate: 10 }, b: { confidence: 0.6, estimate: 2 }, c: { confidence: 0.3, estimate: 1 }
      };
      const f = fixture(["a", "b", "c"], (id, isBid) => (isBid ? bid(bids[id]!) : `${id} answer`));
      const score = vi.fn((entry: { confidence: number; estimate?: number }, agentId: string) => {
        expect(typeof agentId).toBe("string");
        return entry.confidence / (entry.estimate ?? 1);
      });
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b", "c"], score }).run("t");
      expect(score).toHaveBeenCalledTimes(3);
      expect(result.winner).toBe("c");
      expect(result.bids.map((entry) => entry.score)).toEqual([0.09, 0.3, 0.3]);
      const tie = await createAuctionSwarm(f.app, { bidders: ["b", "c"], score: () => 1 }).run("t");
      expect(tie.winner).toBe("c");
    });

    it("rejects a run whose score function throws or returns a non-finite number, before the task runs", async () => {
      const f = fixture(["a"], (_id, isBid) => (isBid ? bid({ confidence: 0.5 }) : "answer"));
      const run = vi.spyOn(f.app, "run");
      const boom = new Error("score boom");
      await expect(createAuctionSwarm(f.app, { bidders: ["a"], score: () => { throw boom; } }).run("t")).rejects.toBe(boom);
      await expect(createAuctionSwarm(f.app, { bidders: ["a"], score: () => Number.NaN }).run("t")).rejects.toThrow(/finite number/);
      expect(run.mock.calls.filter((call) => call[1] === "t")).toHaveLength(0);
    });
  });

  describe("reserve and fallback", () => {
    it("awards only bids whose confidence meets the reserve", async () => {
      const f = fixture(["a", "b"], (id, isBid) => (isBid ? bid({ confidence: id === "a" ? 0.9 : 0.6 }) : `${id} answer`));
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b"], reserve: 0.6, score: (entry) => 1 - entry.confidence }).run("t");
      expect(result.winner).toBe("b");
      expect(result.bids.map((entry) => entry.agentId)).toEqual(["a", "b"]);
    });

    it("runs the fallback when no bid meets the reserve, and reports the bids that were made", async () => {
      const f = fixture(["a", "b", "backup"], (id, isBid) => (isBid ? bid({ confidence: 0.2 }) : `${id} answer`));
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b"], reserve: 0.5, fallback: "backup" }).run("t");
      expect(result).toMatchObject({ winner: "backup", fallback: true, text: "backup answer" });
      expect(result.bids.map((entry) => entry.agentId)).toEqual(["a", "b"]);
      expect(f.calls.filter((call) => call.id === "backup").map((call) => call.bid)).toEqual([false]);
    });

    it("runs the fallback when every bidder fails", async () => {
      const f = fixture(["a", "backup"], (id, isBid) => (isBid ? new Error(`${id} down`) : `${id} answer`));
      const result = await createAuctionSwarm(f.app, { bidders: ["a"], fallback: "backup" }).run("t");
      expect(result.winner).toBe("backup");
      expect(result.failures.map((failure) => failure.agentId)).toEqual(["a"]);
    });

    it("throws auction_no_award with the bids and failures when nothing meets the reserve and there is no fallback", async () => {
      const f = fixture(["a", "b"], (id, isBid) => (isBid ? (id === "a" ? bid({ confidence: 0.1 }) : new Error("b down")) : "answer"));
      const run = vi.spyOn(f.app, "run");
      const error = await createAuctionSwarm(f.app, { bidders: ["a", "b"], reserve: 0.5 }).run("t").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AuctionSwarmError);
      expect(error).toMatchObject({ name: "AuctionSwarmError", code: "auction_no_award" });
      const typed = error as AuctionSwarmError;
      expect(typed.bids).toEqual([{ agentId: "a", confidence: 0.1, score: 0.1 }]);
      expect(typed.failures.map((failure) => failure.agentId)).toEqual(["b"]);
      expect(String((typed.failures[0]!.error as Error).message)).toContain("b down");
      expect(run.mock.calls.filter((call) => call[1] === "t")).toHaveLength(0);
    });

    it("throws auction_no_award when every bidder fails and there is no fallback", async () => {
      const f = fixture(["a", "b"], () => new Error("down"));
      await expect(createAuctionSwarm(f.app, { bidders: ["a", "b"] }).run("t")).rejects.toMatchObject({
        code: "auction_no_award", bids: [], failures: [expect.objectContaining({ agentId: "a" }), expect.objectContaining({ agentId: "b" })]
      });
    });
  });

  describe("failures and structured bids", () => {
    it.each([
      ["prose", "I can do it"],
      ["confidence above 1", bid({ confidence: 1.2 })],
      ["a negative estimate", bid({ confidence: 0.5, estimate: -1 })],
      ["a plan over the cap", bid({ confidence: 0.5, plan: "x".repeat(AUCTION_SWARM_MAX_PLAN_CHARS + 1) })],
      ["an extra field", bid({ confidence: 0.5, bribe: 100 })],
      ["a missing confidence", bid({ estimate: 2 })]
    ])("lists a bidder that returns %s in failures and never awards it, without a repair turn", async (_name, reply) => {
      const f = fixture(["bad", "good"], (id, isBid) => (isBid ? (id === "bad" ? reply : bid({ confidence: 0.1 })) : `${id} answer`));
      const result = await createAuctionSwarm(f.app, { bidders: ["bad", "good"] }).run("t");
      expect(result.winner).toBe("good");
      expect(result.bids.map((entry) => entry.agentId)).toEqual(["good"]);
      expect(result.failures).toEqual([{ agentId: "bad", error: expect.anything() }]);
      expect(f.calls.filter((call) => call.id === "bad")).toHaveLength(1);
    });

    it("accepts a plan at exactly the cap and an estimate of zero", async () => {
      const plan = "p".repeat(AUCTION_SWARM_MAX_PLAN_CHARS);
      const f = fixture(["a"], (_id, isBid) => (isBid ? bid({ confidence: 0, estimate: 0, plan }) : "answer"));
      const result = await createAuctionSwarm(f.app, { bidders: ["a"] }).run("t");
      expect(result.bids).toEqual([{ agentId: "a", confidence: 0, estimate: 0, plan, score: 0 }]);
    });

    it("counts the plan cap in code points, as the bid schema does", async () => {
      const plan = "\u{1F600}".repeat(AUCTION_SWARM_MAX_PLAN_CHARS);
      const f = fixture(["a", "b"], (id, isBid) => (isBid ? bid({ confidence: 0.5, plan: id === "a" ? plan : `${plan}x` }) : "answer"));
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b"] }).run("t");
      expect(result.bids.map((entry) => [entry.agentId, entry.plan?.length])).toEqual([["a", 2 * AUCTION_SWARM_MAX_PLAN_CHARS]]);
      expect(result.failures.map((failure) => failure.agentId)).toEqual(["b"]);
    });

    it("re-validates a bid from a runJson override that skips the schema", async () => {
      const { app } = fixture(["a", "b"], (id) => `${id} answer`);
      vi.spyOn(app, "runJson").mockImplementation((async (agentId: string) =>
        ({ json: agentId === "a" ? { confidence: "high" } : { confidence: 0.2 } })) as never);
      const result = await createAuctionSwarm(app, { bidders: ["a", "b"] }).run("t");
      expect(result.winner).toBe("b");
      expect(result.failures.map((failure) => failure.agentId)).toEqual(["a"]);
    });

    it("lists failures in declaration order, not completion order", async () => {
      const slow = deferred<string | Error>();
      const f = fixture(["a", "b", "c"], (id, isBid) => {
        if (!isBid) return `${id} answer`;
        if (id === "a") return slow.promise;
        if (id === "b") return new Error("b down");
        queueMicrotask(() => slow.resolve(new Error("a down")));
        return bid({ confidence: 0.5 });
      });
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b", "c"] }).run("t");
      expect(result.failures.map((failure) => failure.agentId)).toEqual(["a", "b"]);
    });

    it("lets an error from the winning run propagate", async () => {
      const f = fixture(["a"], (_id, isBid) => (isBid ? bid({ confidence: 0.5 }) : new Error("winner down")));
      await expect(createAuctionSwarm(f.app, { bidders: ["a"] }).run("t")).rejects.toThrow(/winner down/);
    });

    it("rejects a winning run that resolves without text", async () => {
      const f = fixture(["a"], (_id, isBid) => (isBid ? bid({ confidence: 0.5 }) : "unused"));
      const original = f.app.run.bind(f.app);
      // An app.run adapter can resolve a blank answer that the native runtime would reject itself.
      vi.spyOn(f.app, "run").mockImplementation((async (...args: unknown[]) => args[1] === "t"
        ? { id: "r", agentId: "a", sessionId: "s", traceId: "t", content: "  ", messages: [], toolResults: [], learningItems: [], memoriesWritten: [] }
        : Reflect.apply(original, f.app, args)) as never);
      await expect(createAuctionSwarm(f.app, { bidders: ["a"] }).run("t")).rejects.toThrow(/Auction swarm answer contains no text/);
    });
  });

  describe("concurrency", () => {
    it("keeps at most `concurrency` bids in flight and starts them in declaration order", async () => {
      let inFlight = 0;
      let peak = 0;
      const order: string[] = [];
      const ids = ["a", "b", "c", "d", "e"];
      const f = fixture(ids, async (id, isBid) => {
        if (!isBid) return `${id} answer`;
        order.push(id);
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return bid({ confidence: 0.5 });
      });
      await createAuctionSwarm(f.app, { bidders: ids, concurrency: 2 }).run("t");
      expect(peak).toBe(2);
      expect(order).toEqual(ids);
    });
  });

  describe("run options", () => {
    const unsupported = ["journal", "pendingToolTurn", "receiptCarry", "handoffResume"] as const;
    it.each(unsupported)("refuses %s before any bid", async (key) => {
      const f = fixture(["a"], () => bid({ confidence: 0.5 }));
      const runJson = vi.spyOn(f.app, "runJson");
      await expect(createAuctionSwarm(f.app, { bidders: ["a"] }).run("t", { [key]: null } as never)).rejects.toThrow(`Auction swarm run options do not support ${key}.`);
      expect(runJson).not.toHaveBeenCalled();
    });

    it("refuses a blank or non-string task", async () => {
      const f = fixture(["a"], () => bid({ confidence: 0.5 }));
      const swarm = createAuctionSwarm(f.app, { bidders: ["a"] });
      await expect(swarm.run(" ")).rejects.toThrow(TypeError);
      await expect(swarm.run(1 as never)).rejects.toThrow(TypeError);
      expect(f.calls).toHaveLength(0);
    });

    it("forwards identity and metadata to every bid run and the winning run", async () => {
      const f = fixture(["a", "b"], (id, isBid) => (isBid ? bid({ confidence: id === "a" ? 0.9 : 0.1 }) : `${id} answer`));
      const runJson = vi.spyOn(f.app, "runJson");
      const run = vi.spyOn(f.app, "run");
      const identity = { userId: "u1", orgId: "o1", workspaceId: "w1", metadata: { ticket: "T-1" } };
      await createAuctionSwarm(f.app, { bidders: ["a", "b"] }).run("t", identity);
      for (const call of runJson.mock.calls) expect(call[2]).toMatchObject(identity);
      const winning = run.mock.calls.find((call) => call[1] === "t")!;
      expect(winning[2]).toMatchObject(identity);
    });
  });

  describe("session ids", () => {
    it("gives each bid run and the winning run its own session derived from the caller's", async () => {
      const f = fixture(["a", "b"], (id, isBid) => (isBid ? bid({ confidence: id === "a" ? 0.9 : 0.1 }) : `${id} answer`));
      const runJson = vi.spyOn(f.app, "runJson");
      const run = vi.spyOn(f.app, "run");
      const result = await createAuctionSwarm(f.app, { bidders: ["a", "b"] }).run("t", { sessionId: "s1" });
      expect(runJson.mock.calls.map((call) => [call[0], (call[2] as { sessionId?: string }).sessionId])).toEqual([["a", "s1/bid/a"], ["b", "s1/bid/b"]]);
      const winning = run.mock.calls.find((call) => call[1] === "t")!;
      expect((winning[2] as { sessionId?: string }).sessionId).toBe("s1/award/a");
      expect(result.output.sessionId).toBe("s1/award/a");
    });

    it("derives the fallback's session the same way", async () => {
      const f = fixture(["a", "backup"], (id, isBid) => (isBid ? new Error("down") : `${id} answer`));
      const result = await createAuctionSwarm(f.app, { bidders: ["a"], fallback: "backup" }).run("t", { sessionId: "s2" });
      expect(result.output.sessionId).toBe("s2/award/backup");
    });

    it("sets no session id when the caller gives none", async () => {
      const f = fixture(["a"], (_id, isBid) => (isBid ? bid({ confidence: 0.5 }) : "answer"));
      const runJson = vi.spyOn(f.app, "runJson");
      const run = vi.spyOn(f.app, "run");
      await createAuctionSwarm(f.app, { bidders: ["a"] }).run("t");
      expect((runJson.mock.calls[0]![2] as { sessionId?: string }).sessionId).toBeUndefined();
      expect((run.mock.calls.find((call) => call[1] === "t")![2] as { sessionId?: string }).sessionId).toBeUndefined();
    });
  });

  describe("abort signal", () => {
    it("throws the signal's reason before any bid when already aborted", async () => {
      const f = fixture(["a"], () => bid({ confidence: 0.5 }));
      const controller = new AbortController();
      const reason = new Error("stop");
      controller.abort(reason);
      await expect(createAuctionSwarm(f.app, { bidders: ["a"] }).run("t", { signal: controller.signal })).rejects.toBe(reason);
      expect(f.calls).toHaveLength(0);
    });

    it("stops starting bids and never runs the task once aborted during bidding", async () => {
      const controller = new AbortController();
      const reason = new Error("stop");
      const f = fixture(["a", "b", "c"], (id, isBid) => {
        if (!isBid) return `${id} answer`;
        if (id === "a") controller.abort(reason);
        return bid({ confidence: 0.5 });
      });
      const run = vi.spyOn(f.app, "run");
      await expect(createAuctionSwarm(f.app, { bidders: ["a", "b", "c"], concurrency: 1 }).run("t", { signal: controller.signal })).rejects.toBe(reason);
      expect(f.calls.map((call) => call.id)).toEqual(["a"]);
      expect(run.mock.calls.filter((call) => call[1] === "t")).toHaveLength(0);
    });

    it("forwards the signal to every bid run and the winning run", async () => {
      const controller = new AbortController();
      const f = fixture(["a"], (_id, isBid) => (isBid ? bid({ confidence: 0.5 }) : "answer"));
      const runJson = vi.spyOn(f.app, "runJson");
      const run = vi.spyOn(f.app, "run");
      await createAuctionSwarm(f.app, { bidders: ["a"] }).run("t", { signal: controller.signal });
      expect((runJson.mock.calls[0]![2] as { signal?: AbortSignal }).signal).toBe(controller.signal);
      expect((run.mock.calls.find((call) => call[1] === "t")![2] as { signal?: AbortSignal }).signal).toBe(controller.signal);
    });

    it("throws an AbortError when the signal is aborted without a reason value", async () => {
      const f = fixture(["a"], () => bid({ confidence: 0.5 }));
      const signal = { aborted: true, reason: undefined, addEventListener() {}, removeEventListener() {} } as unknown as AbortSignal;
      await expect(createAuctionSwarm(f.app, { bidders: ["a"] }).run("t", { signal })).rejects.toMatchObject({ name: "AbortError" });
    });
  });
});
