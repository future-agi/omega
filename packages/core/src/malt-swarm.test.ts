import { describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { ModelRequest, ModelResponse } from "./types.js";
import { createMaltSwarm, MaltSwarmError, MALT_SWARM_LIMITS } from "./malt-swarm.js";

// Deterministic, local function providers only: no external/model evidence.
type Respond = (id: string, request: ModelRequest, call: number) => ModelResponse | Promise<ModelResponse>;
function fixture(respond: Respond, ids = ["creator", "v1", "v2", "v3", "refiner"]) {
  const calls: { id: string; request: ModelRequest; call: number }[] = [];
  const counts = new Map<string, number>();
  const app = createOmega({
    agents: ids.map((id) => agent({ id, name: id, instructions: `Instructions for ${id}`, model: id, sandbox: { mode: "none" } })),
    providers: ids.map((id) => ({ id, supports: ["text" as const], async generate(request: ModelRequest) {
      const call = (counts.get(id) ?? 0) + 1;
      counts.set(id, call);
      calls.push({ id, request, call });
      return respond(id, request, call);
    } }))
  });
  return { app, calls };
}
function userText(request: ModelRequest): string {
  return String(request.messages.filter((message) => message.role === "user").at(-1)?.content);
}
function payload(request: ModelRequest): Record<string, unknown> {
  const text = userText(request);
  return JSON.parse(text.slice(text.indexOf("\n{") + 1)) as Record<string, unknown>;
}
const pass = { content: JSON.stringify({ verdict: "pass", issues: [] }) };
const fail = (...issues: string[]) => ({ content: JSON.stringify({ verdict: "fail", issues }) });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("createMaltSwarm run options", () => {
  it("applies completionContract only to the creator and refiner runs, never to a verifier (lens #5723-#5726 P2)", async () => {
    const { app } = fixture((id) => id.startsWith("v") ? pass : { content: `${id} draft` });
    const runJson = vi.spyOn(app, "runJson");
    const run = vi.spyOn(app, "run");
    const contract = { requiredOutputs: [], maxContinuations: 0 };
    const malt = createMaltSwarm(app, { creator: "creator", verifiers: ["v1", "v2"], refiner: "refiner" });
    const result = await malt.run("Write the summary.", { completionContract: contract });
    expect(result.final).toBe("verified");
    expect(runJson.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of runJson.mock.calls) expect(Object.hasOwn(call[2] as object, "completionContract")).toBe(false);
    const creatorRuns = run.mock.calls.filter((call) => call[0] === "creator");
    expect(creatorRuns.length).toBeGreaterThanOrEqual(1);
    for (const call of creatorRuns) expect(call[2]).toMatchObject({ completionContract: contract });
  });
});

describe("createMaltSwarm validation", () => {
  const { app } = fixture(() => ({ content: "x" }));
  it("refuses a non-app, a journal app, unregistered, blank or duplicate members and out-of-range limits", () => {
    expect(() => createMaltSwarm({} as never, { creator: "creator", verifiers: ["v1"], refiner: "refiner" })).toThrow(TypeError);
    const journalApp = createOmega({ agents: [agent({ id: "a", name: "a", instructions: "a", model: "echo" })],
      journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "r" } } as never);
    expect(() => createMaltSwarm(journalApp, { creator: "a", verifiers: ["a"], refiner: "a" })).toThrow(/constructor journal/);
    expect(() => createMaltSwarm(app, null as never)).toThrow(TypeError);
    expect(() => createMaltSwarm(app, { creator: "missing", verifiers: ["v1"], refiner: "refiner" })).toThrow();
    expect(() => createMaltSwarm(app, { creator: " ", verifiers: ["v1"], refiner: "refiner" })).toThrow(TypeError);
    expect(() => createMaltSwarm(app, { creator: "creator", verifiers: ["v1"], refiner: "missing" })).toThrow();
    expect(() => createMaltSwarm(app, { creator: "creator", verifiers: ["v1", "missing"], refiner: "refiner" })).toThrow();
    expect(() => createMaltSwarm(app, { creator: "creator", verifiers: [], refiner: "refiner" })).toThrow(RangeError);
    expect(() => createMaltSwarm(app, { creator: "creator", verifiers: "v1" as never, refiner: "refiner" })).toThrow(RangeError);
    expect(() => createMaltSwarm(app, { creator: "creator", verifiers: Array.from({ length: 17 }, () => "v1"), refiner: "refiner" })).toThrow(RangeError);
    expect(() => createMaltSwarm(app, { creator: "creator", verifiers: ["v1", "v1"], refiner: "refiner" })).toThrow(/distinct/);
    for (const rounds of [0, 6, 1.5, "2"]) {
      expect(() => createMaltSwarm(app, { creator: "creator", verifiers: ["v1"], refiner: "refiner", rounds: rounds as never })).toThrow(RangeError);
    }
    for (const concurrency of [0, 17, 2.5]) {
      expect(() => createMaltSwarm(app, { creator: "creator", verifiers: ["v1"], refiner: "refiner", concurrency })).toThrow(RangeError);
    }
    expect(MALT_SWARM_LIMITS).toMatchObject({ verifiers: 16, rounds: 5, concurrency: 16, issues: 20, issueCodePoints: 500 });
  });

  it("refuses a blank task before any run", async () => {
    const f = fixture(() => ({ content: "x" }));
    const swarm = createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner" });
    await expect(swarm.run("  ")).rejects.toThrow(TypeError);
    await expect(swarm.run(1 as never)).rejects.toThrow(TypeError);
    expect(f.calls).toHaveLength(0);
  });
});

describe("createMaltSwarm runs", () => {
  it("returns the creator's draft as verified when every verifier passes in the first round", async () => {
    const f = fixture((id) => id === "creator" ? { content: "draft one" } : pass);
    const result = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2"], refiner: "refiner" }).run("What is 2+2?");
    expect(result.final).toBe("verified");
    expect(result.text).toBe("draft one");
    expect(result.output.agentId).toBe("creator");
    expect(result.rounds).toEqual([{ round: 1, draft: "draft one", verdicts: [
      { agentId: "v1", verdict: "pass", issues: [] }, { agentId: "v2", verdict: "pass", issues: [] }] }]);
    expect(result.failures).toEqual([]);
    expect(f.calls.map((call) => call.id)).toEqual(["creator", "v1", "v2"]);
    expect(userText(f.calls[0]!.request)).toBe("What is 2+2?");
    expect(payload(f.calls[1]!.request)).toMatchObject({ stage: "verify", round: 1, task: "What is 2+2?", draft: "draft one" });
  });

  it("refines after a fail and returns the refinement as verified when the next round passes", async () => {
    const f = fixture((id, _request, call) => {
      if (id === "creator") return { content: "draft one" };
      if (id === "refiner") return { content: "draft two" };
      return id === "v2" && call === 1 ? fail("wrong sum") : pass;
    });
    const result = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2"], refiner: "refiner", rounds: 2 }).run("task");
    expect(result.final).toBe("verified");
    expect(result.text).toBe("draft two");
    expect(result.output.agentId).toBe("refiner");
    expect(result.rounds).toHaveLength(2);
    expect(result.rounds[0]).toEqual({ round: 1, draft: "draft one", refined: "draft two", verdicts: [
      { agentId: "v1", verdict: "pass", issues: [] }, { agentId: "v2", verdict: "fail", issues: ["wrong sum"] }] });
    expect(result.rounds[1]).toMatchObject({ round: 2, draft: "draft two" });
    expect(result.rounds[1]!.refined).toBeUndefined();
    const refine = payload(f.calls.find((call) => call.id === "refiner")!.request);
    expect(refine).toMatchObject({ stage: "refine", round: 1, task: "task", draft: "draft one", verdicts: [
      { label: "verifier-1", agentId: "v1", verdict: "pass", issues: [] },
      { label: "verifier-2", agentId: "v2", verdict: "fail", issues: ["wrong sum"] }] });
  });

  it("returns the last refinement as rounds_exhausted when every round has a fail", async () => {
    let refinements = 0;
    const f = fixture((id) => {
      if (id === "creator") return { content: "draft" };
      if (id === "refiner") return { content: `refined ${++refinements}` };
      return fail("still wrong");
    });
    const result = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner", rounds: 3 }).run("task");
    expect(result.final).toBe("rounds_exhausted");
    expect(result.text).toBe("refined 3");
    expect(result.rounds.map((round) => [round.draft, round.refined])).toEqual([["draft", "refined 1"], ["refined 1", "refined 2"], ["refined 2", "refined 3"]]);
    expect(f.calls.filter((call) => call.id === "v1")).toHaveLength(3);
  });

  it("counts an invalid verdict as a value-free fail and lists it in failures", async () => {
    const long = "x".repeat(501);
    const f = fixture((id, _request, call) => {
      if (id === "creator") return { content: "draft" };
      if (id === "refiner") return { content: "refined" };
      if (id === "v1") return call === 1 ? { content: "not json SECRET" } : pass;
      if (id === "v2") return call === 1 ? { content: JSON.stringify({ verdict: "fail", issues: [long] }) } : pass;
      return call === 1 ? { content: JSON.stringify({ verdict: "maybe", issues: [] }) } : pass;
    });
    const result = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2", "v3"], refiner: "refiner", rounds: 2 }).run("task");
    expect(result.final).toBe("verified");
    const verdicts = result.rounds[0]!.verdicts;
    expect(verdicts.map((entry) => [entry.agentId, entry.verdict, entry.failed])).toEqual([["v1", "fail", true], ["v2", "fail", true], ["v3", "fail", true]]);
    for (const entry of verdicts) expect(entry.issues).toEqual(["The verifier did not return a valid verdict."]);
    expect(JSON.stringify(verdicts)).not.toContain("SECRET");
    expect(result.failures.map((failure) => [failure.round, failure.agentId])).toEqual([[1, "v1"], [1, "v2"], [1, "v3"]]);
    // One run per verifier and round: no repair turns.
    expect(f.calls.filter((call) => call.id === "v1")).toHaveLength(2);
  });

  it("accepts 20 issues of 500 code points (astral characters count once) and refuses 21", async () => {
    const astral = "😀".repeat(500);
    const f = fixture((id) => {
      if (id === "creator") return { content: "draft" };
      if (id === "refiner") return { content: "refined" };
      if (id === "v1") return fail(...Array.from({ length: 20 }, () => astral));
      return fail(...Array.from({ length: 21 }, () => "i"));
    });
    const result = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2"], refiner: "refiner" }).run("task");
    expect(result.rounds[0]!.verdicts[0]).toEqual({ agentId: "v1", verdict: "fail", issues: Array.from({ length: 20 }, () => astral) });
    expect(result.rounds[0]!.verdicts[1]!.failed).toBe(true);
  });

  it("counts a rejected or blocked verifier run as a fail and keeps going", async () => {
    const f = fixture((id, _request, call) => {
      if (id === "creator") return { content: "draft" };
      if (id === "refiner") return { content: "refined" };
      if (id === "v1" && call === 1) throw new Error("provider down");
      return pass;
    });
    const result = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2"], refiner: "refiner", rounds: 2 }).run("task");
    expect(result.final).toBe("verified");
    expect(result.text).toBe("refined");
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ round: 1, agentId: "v1" });
    expect(result.failures[0]!.error).toBeInstanceOf(Error);
  });

  it("rejects with a typed creator error carrying no rounds", async () => {
    const f = fixture((id) => { if (id === "creator") throw new Error("creator down"); return pass; });
    const error = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner" }).run("task").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MaltSwarmError);
    expect(error).toMatchObject({ stage: "creator", round: 1, rounds: [], failures: [], name: "MaltSwarmError" });
    expect((error as MaltSwarmError).cause).toBeInstanceOf(Error);
    expect(f.calls.map((call) => call.id)).toEqual(["creator"]);
  });

  it("rejects with a typed refiner error carrying the completed rounds, and treats a blank answer as a failure", async () => {
    const f = fixture((id, _request, call) => {
      if (id === "creator") return { content: "draft" };
      if (id === "refiner") return call === 1 ? { content: "refined" } : { content: "   " };
      return fail("bad");
    });
    const error = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner", rounds: 3 }).run("task").catch((e: unknown) => e) as MaltSwarmError;
    expect(error).toBeInstanceOf(MaltSwarmError);
    expect(error.stage).toBe("refiner");
    expect(error.round).toBe(2);
    expect(error.rounds).toEqual([{ round: 1, draft: "draft", refined: "refined", verdicts: [{ agentId: "v1", verdict: "fail", issues: ["bad"] }] }]);
  });

  it("keeps at most `concurrency` verifiers in flight and reports verdicts in configured order", async () => {
    const gates = new Map(["v1", "v2", "v3"].map((id) => [id, deferred<ModelResponse>()]));
    let inFlight = 0;
    let peak = 0;
    const f = fixture(async (id) => {
      if (id === "creator") return { content: "draft" };
      inFlight++;
      peak = Math.max(peak, inFlight);
      try { return await gates.get(id)!.promise; } finally { inFlight--; }
    });
    const running = createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2", "v3"], refiner: "refiner", concurrency: 2 }).run("task");
    await vi.waitFor(() => expect(f.calls.map((call) => call.id)).toEqual(["creator", "v1", "v2"]));
    gates.get("v2")!.resolve(pass);
    await vi.waitFor(() => expect(f.calls.map((call) => call.id)).toEqual(["creator", "v1", "v2", "v3"]));
    gates.get("v3")!.resolve(pass);
    gates.get("v1")!.resolve(pass);
    const result = await running;
    expect(peak).toBe(2);
    expect(result.rounds[0]!.verdicts.map((entry) => entry.agentId)).toEqual(["v1", "v2", "v3"]);
  });

  it("derives a session id per role and round, forwards identity and never writes the caller's session", async () => {
    const f = fixture((id, _request, call) => {
      if (id === "creator") return { content: "draft" };
      if (id === "refiner") return { content: "refined" };
      return call === 1 && id === "v1" ? fail("x") : pass;
    });
    const spy = vi.spyOn(f.app, "run");
    const jsonSpy = vi.spyOn(f.app, "runJson");
    await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2"], refiner: "refiner", rounds: 2 })
      .run("task", { sessionId: "s", userId: "u", metadata: { purpose: "test" } });
    const runSessions = spy.mock.calls.filter((call) => call[0] === "creator" || call[0] === "refiner")
      .map((call) => [call[0], (call[2] as { sessionId?: string }).sessionId]);
    expect(runSessions).toEqual([["creator", "s/malt-swarm/creator"], ["refiner", "s/malt-swarm/refiner-r1"]]);
    const verifierSessions = jsonSpy.mock.calls.map((call) => [call[0], (call[2] as { sessionId?: string }).sessionId]);
    expect(verifierSessions).toEqual([
      ["v1", "s/malt-swarm/verifier-1-r1"], ["v2", "s/malt-swarm/verifier-2-r1"],
      ["v1", "s/malt-swarm/verifier-1-r2"], ["v2", "s/malt-swarm/verifier-2-r2"]]);
    for (const call of [...spy.mock.calls, ...jsonSpy.mock.calls]) {
      expect(call[2]).toMatchObject({ userId: "u", metadata: { purpose: "test" }, history: [] });
    }
    for (const call of jsonSpy.mock.calls) expect(call[2]).toMatchObject({ maxRepairs: 0, includeRaw: false, maxHandoffs: 0 });
  });

  it("starts every run from a caller's history (Av-N1)", async () => {
    const f = fixture((id) => id === "creator" ? { content: "draft" } : pass);
    const history = [{ role: "user" as const, content: "Earlier question." }, { role: "assistant" as const, content: "Earlier answer." }];
    const result = await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner" }).run("task", { history });
    expect(result.final).toBe("verified");
    for (const call of f.calls) {
      expect(call.request.messages.filter((message) => message.role !== "system").slice(0, 2)).toEqual(history);
    }
  });

  it("gives no run a session id when the caller has none", async () => {
    const f = fixture((id) => id === "creator" ? { content: "draft" } : pass);
    const spy = vi.spyOn(f.app, "run");
    await createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner" }).run("task");
    expect((spy.mock.calls[0]![2] as { sessionId?: string }).sessionId).toBeUndefined();
  });

  it("rejects with the abort reason, not a swarm error, and starts no more runs", async () => {
    const controller = new AbortController();
    const gate = deferred<ModelResponse>();
    const f = fixture(async (id) => {
      if (id === "creator") return { content: "draft" };
      return gate.promise;
    });
    const running = createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1", "v2"], refiner: "refiner", concurrency: 1 })
      .run("task", { signal: controller.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(f.calls.map((call) => call.id)).toEqual(["creator", "v1"]));
    const reason = new Error("stop");
    controller.abort(reason);
    gate.resolve(fail("x"));
    expect(await running).toBe(reason);
    expect(f.calls.map((call) => call.id)).toEqual(["creator", "v1"]);
    const pre = fixture(() => ({ content: "x" }));
    await expect(createMaltSwarm(pre.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner" }).run("task", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(pre.calls).toHaveLength(0);
  });

  it("refuses execution-bound and agent-choosing run options before any run", async () => {
    const f = fixture(() => ({ content: "x" }));
    const swarm = createMaltSwarm(f.app, { creator: "creator", verifiers: ["v1"], refiner: "refiner" });
    for (const key of ["journal", "pendingToolTurn", "receiptCarry", "handoffResume", "agentId"]) {
      await expect(swarm.run("task", { [key]: key === "agentId" ? "v1" : {} } as never)).rejects.toThrow(new RegExp(`do not support ${key}`));
    }
    await expect(swarm.run("task", null as never)).rejects.toThrow(TypeError);
    await expect(swarm.run("task", { sessionId: " " })).rejects.toThrow(TypeError);
    await expect(swarm.run("task", { history: "no" as never })).rejects.toThrow(TypeError);
    expect(f.calls).toHaveLength(0);
  });
});
