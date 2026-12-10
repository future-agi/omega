import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { createOmega, type OmegaAppRunOptions } from "./framework.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import type { AgentSpec, RunInput } from "./types.js";

const billingHandoff: ScriptedTurn = {
  toolCalls: [{ id: "handoff-1", name: "omega_handoff", arguments: { agent: "billing", reason: "Billing handles refunds." } }]
};

function sessionKey(sessionId: string, scopes: { orgId?: string; workspaceId?: string; userId?: string } = {}) {
  return JSON.stringify(["omega-swarm/v1", scopes.orgId ?? null, scopes.workspaceId ?? null, scopes.userId ?? null, sessionId]);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(turns: readonly ScriptedTurn[] = ["done"]) {
  const model = scriptedModel({ turns });
  const agents: AgentSpec[] = [
    { id: "main", name: "Main", instructions: "You are main.", model: model.id, tools: [], handoffs: ["billing"] },
    { id: "billing", name: "Billing", instructions: "You are billing.", model: model.id, tools: [] }
  ];
  const app = createOmega({ providers: [model], agents, defaultAgent: "main", autoTracing: false });
  const active = new Map<string, string>();
  const store = {
    get: vi.fn(async (sessionId: string) => active.get(sessionId)),
    set: vi.fn(async (sessionId: string, agentId: string) => { active.set(sessionId, agentId); })
  };
  const run = vi.fn((input: RunInput["input"], options: OmegaAppRunOptions) => app.run(input, options));
  const swarm = core.createSwarmSession({ run, store, defaultAgent: "main", agents: agents.map((agent) => agent.id) });
  return { model, active, store, run, swarm };
}

const system = (model: ReturnType<typeof scriptedModel>, call: number) =>
  model.requests[call]!.messages.find((message) => message.role === "system")!.content;

describe("createSwarmSession", () => {
  it("starts the first turn at the default and saves the specialist that completes a native handoff", async () => {
    const { swarm, model, active, store, run } = setup([billingHandoff, "Refund approved."]);
    const output = await swarm.run("Please refund my invoice.", { sessionId: "session-a", maxHandoffs: 2 });

    expect(run).toHaveBeenCalledWith("Please refund my invoice.", expect.objectContaining({ agentId: "main", sessionId: "session-a", maxHandoffs: 2 }));
    expect(system(model, 0)).toContain("You are main.");
    expect(system(model, 1)).toContain("You are billing.");
    expect(model.requests[0]!.tools?.map((tool) => tool.name)).toContain("omega_handoff");
    expect(output.agentId).toBe("billing");
    expect(output.content).toBe("Refund approved.");
    expect(active.get(sessionKey("session-a"))).toBe("billing");
    expect(store.set).toHaveBeenCalledExactlyOnceWith(sessionKey("session-a"), "billing");
  });

  it("starts the next turn in the same session at the saved specialist", async () => {
    const { swarm, model, run, store } = setup([billingHandoff, "Refund approved.", "It arrives tomorrow."]);
    await swarm.run("Refund please.", { sessionId: "session-a", userId: "customer-1", maxHandoffs: 2 });
    const output = await swarm.run("When does it arrive?", {
      sessionId: "session-a", userId: "customer-1", metadata: { topic: "refund" },
      history: [{ role: "assistant", content: "Refund approved." }]
    });

    expect(run.mock.calls[1]![1]).toMatchObject({ agentId: "billing", sessionId: "session-a", userId: "customer-1", metadata: { topic: "refund" } });
    expect(system(model, 2)).toContain("You are billing.");
    expect(model.requests[2]!.messages).toContainEqual({ role: "assistant", content: "Refund approved." });
    expect(output.agentId).toBe("billing");
    expect(store.get).toHaveBeenCalledTimes(2);
  });

  it("starts another session at the default without changing the first session", async () => {
    const { swarm, active, run } = setup([billingHandoff, "Refund approved.", "Hello."]);
    await swarm.run("Refund please.", { sessionId: "session-a", maxHandoffs: 2 });
    await swarm.run("Hello.", { sessionId: "session-b" });

    expect(run.mock.calls[1]![1].agentId).toBe("main");
    expect([...active]).toEqual([[sessionKey("session-a"), "billing"], [sessionKey("session-b"), "main"]]);
  });

  it.each(["orgId", "workspaceId", "userId"] as const)(
    "two tenants sharing one sessionId keep separate active agents (%s)", async (scope) => {
      const { swarm, model, run, active } = setup([
        billingHandoff, "First tenant answered.", "Second tenant answered.",
        "First tenant follow up.", "Second tenant follow up."
      ]);
      const first = { sessionId: "shared", orgId: "org-a", workspaceId: "workspace-a", userId: "user-a", maxHandoffs: 2 };
      const second = { ...first, [scope]: `${scope}-b` };

      expect((await swarm.run("Refund please.", first)).agentId).toBe("billing");
      expect((await swarm.run("Hello.", second)).agentId).toBe("main");
      expect((await swarm.run("More.", first)).agentId).toBe("billing");
      expect((await swarm.run("More.", second)).agentId).toBe("main");
      expect(run.mock.calls.map(([, options]) => options.agentId)).toEqual(["main", "main", "billing", "main"]);
      expect(system(model, 2)).toContain("You are main.");
      expect([...active]).toEqual([
        [sessionKey("shared", first), "billing"], [sessionKey("shared", second), "main"]
      ]);
    }
  );

  it("an inherited toJSON cannot merge two tenants' keys", async () => {
    const { swarm, run, active } = setup();
    const starts: string[] = [];
    const activeAgents: string[] = [];
    // Isolate key routing from unrelated runtime serialization while the prototypes are polluted.
    run.mockImplementation(async (_input, options) => {
      const agentId = options.agentId ?? "main";
      starts.push(agentId);
      return {
        id: "turn", agentId: starts.length === 1 ? "billing" : agentId, sessionId: "shared", content: "Done",
        messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace"
      };
    });
    const previousArray = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
    const previousObject = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    try {
      Object.defineProperty(Array.prototype, "toJSON", { value: () => "collapsed", configurable: true });
      Object.defineProperty(Object.prototype, "toJSON", { value: () => "collapsed", configurable: true });
      for (const orgId of ["org-a", "org-b", "org-a", "org-b"]) {
        activeAgents.push((await swarm.run("Hello", { sessionId: "shared", orgId })).agentId);
      }
    } finally {
      if (previousArray) Object.defineProperty(Array.prototype, "toJSON", previousArray);
      else Reflect.deleteProperty(Array.prototype, "toJSON");
      if (previousObject) Object.defineProperty(Object.prototype, "toJSON", previousObject);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    expect(starts).toEqual(["main", "main", "billing", "main"]);
    expect(activeAgents).toEqual(["billing", "main", "billing", "main"]);
    expect([...active]).toEqual([
      ['["omega-swarm/v1","org-a",null,null,"shared"]', "billing"],
      ['["omega-swarm/v1","org-b",null,null,"shared"]', "main"]
    ]);
  });

  it("a store receives a tenant-scoped key, not the raw sessionId", async () => {
    const { swarm, store, run } = setup();
    const options = { sessionId: "shared", orgId: "org-a", workspaceId: "workspace-a", userId: "user-a" };
    await swarm.run("Hello.", options);

    const key = '["omega-swarm/v1","org-a","workspace-a","user-a","shared"]';
    expect(store.get).toHaveBeenCalledExactlyOnceWith(key);
    expect(store.set).toHaveBeenCalledExactlyOnceWith(key, "main");
    expect(run.mock.calls[0]![1]).toMatchObject(options);
  });

  it("turns for the same sessionId in different orgs may overlap", async () => {
    const entered = deferred(), release = deferred();
    const { swarm, active, run } = setup([
      async () => { entered.resolve(); await release.promise; return "First done."; },
      "Other done.", "First again."
    ]);
    const firstOptions = { sessionId: "shared", orgId: "org-a" };
    const otherOptions = { sessionId: "shared", orgId: "org-b" };
    const first = swarm.run("First.", firstOptions);
    try {
      await entered.promise;
      await expect(swarm.run("Overlap.", firstOptions)).rejects.toThrow(/in progress/);
      await expect(swarm.run("Other.", otherOptions)).resolves.toMatchObject({ content: "Other done." });
      expect(active.get(sessionKey("shared", firstOptions))).toBeUndefined();
      expect(active.get(sessionKey("shared", otherOptions))).toBe("main");
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await first;
    }
    await expect(swarm.run("Retry.", firstOptions)).resolves.toMatchObject({ content: "First again." });
  });

  it("keeps the previous active agent on a rejected run and permits a retry", async () => {
    const failure = new Error("Provider unavailable.");
    const { swarm, active, store, run } = setup([failure, "Recovered."]);
    active.set(sessionKey("session-a"), "billing");

    await expect(swarm.run("Follow up.", { sessionId: "session-a" })).rejects.toThrow("Provider unavailable.");
    expect(active.get(sessionKey("session-a"))).toBe("billing");
    expect(store.set).not.toHaveBeenCalled();
    await swarm.run("Try again.", { sessionId: "session-a" });
    expect(run.mock.calls.map(([, options]) => options.agentId)).toEqual(["billing", "billing"]);
    expect(store.set).toHaveBeenCalledExactlyOnceWith(sessionKey("session-a"), "billing");
  });

  it("falls back from an unknown stored agent and replaces it after success", async () => {
    const { swarm, active, run, store } = setup();
    active.set(sessionKey("session-a"), "removed-specialist");

    await swarm.run("New turn.", { sessionId: "session-a" });
    expect(run.mock.calls[0]![1].agentId).toBe("main");
    expect(active.get(sessionKey("session-a"))).toBe("main");
    expect(store.set).toHaveBeenCalledExactlyOnceWith(sessionKey("session-a"), "main");
  });

  it("does not overwrite an unknown stored agent when the fallback run fails", async () => {
    const { swarm, active, store } = setup([new Error("Turn failed.")]);
    active.set(sessionKey("session-a"), "removed-specialist");

    await expect(swarm.run("New turn.", { sessionId: "session-a" })).rejects.toThrow("Turn failed.");
    expect(active.get(sessionKey("session-a"))).toBe("removed-specialist");
    expect(store.set).not.toHaveBeenCalled();
  });

  it("refuses overlapping turns in one session and releases the session after completion", async () => {
    const entered = deferred(), release = deferred();
    const { swarm, run } = setup([async () => { entered.resolve(); await release.promise; return "First done."; }, "Next done."]);
    const first = swarm.run("First.", { sessionId: "session-a" });
    try {
      await entered.promise;
      await expect(swarm.run("Overlap.", { sessionId: "session-a" })).rejects.toThrow(/in progress/);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await first;
    }
    await expect(swarm.run("Next.", { sessionId: "session-a" })).resolves.toMatchObject({ content: "Next done." });
  });

  it("allows a different session to finish while another session has an active turn", async () => {
    const entered = deferred(), release = deferred();
    const { swarm, active } = setup([async () => { entered.resolve(); await release.promise; return "First done."; }, "Other done."]);
    const first = swarm.run("First.", { sessionId: "session-a" });
    try {
      await entered.promise;
      await expect(swarm.run("Other.", { sessionId: "session-b" })).resolves.toMatchObject({ content: "Other done." });
      expect(active.get(sessionKey("session-a"))).toBeUndefined();
      expect(active.get(sessionKey("session-b"))).toBe("main");
    } finally {
      release.resolve();
      await first;
    }
  });

  it("awaits the store write and refuses overlaps until persistence finishes", async () => {
    const entered = deferred(), release = deferred();
    const { swarm, active, store } = setup();
    store.set.mockImplementationOnce(async (sessionId, agentId) => {
      entered.resolve();
      await release.promise;
      active.set(sessionId, agentId);
    });
    let settled = false;
    const first = swarm.run("First.", { sessionId: "session-a" }).then((output) => { settled = true; return output; });
    try {
      await entered.promise;
      expect(settled).toBe(false);
      expect(active.has(sessionKey("session-a"))).toBe(false);
      await expect(swarm.run("Overlap.", { sessionId: "session-a" })).rejects.toThrow(/in progress/);
    } finally {
      release.resolve();
      await first;
    }
    expect(active.get(sessionKey("session-a"))).toBe("main");
  });

  it("propagates store read errors without dispatch and releases the session for a retry", async () => {
    const { swarm, store, run } = setup();
    store.get.mockRejectedValueOnce(new Error("Read failed."));

    await expect(swarm.run("First.", { sessionId: "session-a" })).rejects.toThrow("Read failed.");
    expect(run).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
    await expect(swarm.run("Retry.", { sessionId: "session-a" })).resolves.toMatchObject({ agentId: "main" });
  });

  it("propagates store write errors and releases the session for a retry", async () => {
    const { swarm, active, store } = setup(["First done.", "Retry done."]);
    store.set.mockRejectedValueOnce(new Error("Write failed."));

    await expect(swarm.run("First.", { sessionId: "session-a" })).rejects.toThrow("Write failed.");
    expect(active.has(sessionKey("session-a"))).toBe(false);
    await expect(swarm.run("Retry.", { sessionId: "session-a" })).resolves.toMatchObject({ content: "Retry done." });
    expect(active.get(sessionKey("session-a"))).toBe("main");
  });

  it("requires a registered default agent and a non-empty explicit session id", async () => {
    const { run, store, swarm } = setup();
    expect(() => core.createSwarmSession({ run, store, defaultAgent: "unknown", agents: ["main", "billing"] })).toThrow(/defaultAgent/);
    await expect(swarm.run("Turn.", { sessionId: "" })).rejects.toThrow(/sessionId/);
    expect(store.get).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["data", "getter"] as const)("refuses a sessionId held only by a prototype before any store access (%s)", async (kind) => {
    const { swarm, store, run, model } = setup();
    const getSessionId = vi.fn(() => "session-a");
    const prototype = kind === "data" ? { sessionId: "session-a" } : Object.defineProperty({}, "sessionId", { get: getSessionId });
    const options = Object.create(prototype) as Parameters<typeof swarm.run>[1];

    await expect(swarm.run("Hello", options)).rejects.toThrow("Swarm session requires a non-empty sessionId.");
    expect(getSessionId).not.toHaveBeenCalled();
    expect(store.get).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(0);
  });

  it.each(["orgId", "userId", "workspaceId"] as const)("does not reintroduce an absent declared %s through a proxy get trap", async (key) => {
    const { swarm, run } = setup();
    const options = new Proxy({ sessionId: "session-a", [key]: undefined }, {
      get: (target, field) => field === key ? "wrong-scope" : Reflect.get(target, field)
    });

    await swarm.run("Hello", options);
    expect(run.mock.calls[0]![1]).toMatchObject({ orgId: undefined, userId: undefined, workspaceId: undefined });
  });

  it("rejects an already-aborted signal from a class getter before model dispatch or persistence", async () => {
    const { swarm, model, store } = setup();
    const controller = new AbortController();
    controller.abort();
    class Options {
      readonly sessionId = "session-a";
      get signal() { return controller.signal; }
    }

    await expect(swarm.run("Hello", new Options())).rejects.toThrow();
    expect(model.requests).toHaveLength(0);
    expect(store.set).not.toHaveBeenCalled();
  });

  it.each(["prototype", "non-enumerable"] as const)("forwards supported %s run controls as OmegaApp reads them", async (kind) => {
    const { swarm, run, model } = setup();
    const controls = {
      history: [{ role: "assistant" as const, content: "Earlier answer." }],
      maxToolCalls: 1,
      maxHandoffs: 2,
      preserveHandoffHistory: true,
      metadata: { topic: "refund" },
      onModelResponse: vi.fn()
    };
    const options = kind === "prototype"
      ? Object.assign(Object.create(controls), { sessionId: "session-a" })
      : Object.defineProperties({ sessionId: "session-a" }, Object.fromEntries(
        Object.entries(controls).map(([key, value]) => [key, { value, enumerable: false }])
      ));

    await swarm.run("Hello", options);
    expect(run.mock.calls[0]![1]).toMatchObject(controls);
    expect(model.requests[0]!.messages).toContainEqual(controls.history[0]);
    expect(controls.onModelResponse).toHaveBeenCalledTimes(1);
  });

  it("reads forwarded runtime controls from proxy descriptors rather than get traps", async () => {
    const { swarm, run, model, store } = setup();
    const options = new Proxy({ sessionId: "session-a", maxToolCalls: 0 }, {
      get: (target, key) => key === "maxToolCalls" ? 1 : Reflect.get(target, key)
    });

    await expect(swarm.run("Hello", options)).rejects.toThrow(/maxToolCalls/);
    expect(run.mock.calls[0]![1].maxToolCalls).toBe(0);
    expect(model.requests).toHaveLength(0);
    expect(store.set).not.toHaveBeenCalled();
  });

  it("reads an enumerable maxToolCalls getter exactly once before dispatch", async () => {
    const { swarm, run, store } = setup();
    let reads = 0;
    const options = {
      sessionId: "session-a",
      get maxToolCalls() {
        if (++reads > 1) throw new Error("maxToolCalls getter read twice.");
        return 1;
      }
    };

    await expect(swarm.run("Hello", options)).resolves.toMatchObject({ content: "done", agentId: "main" });
    expect(reads).toBe(1);
    expect(run.mock.calls[0]![1].maxToolCalls).toBe(1);
    expect(store.set).toHaveBeenCalledExactlyOnceWith(sessionKey("session-a"), "main");
  });

  it("never invokes the get trap for a descriptor-read maxToolCalls control", async () => {
    const { swarm, run, store } = setup();
    const getMaxToolCalls = vi.fn(() => { throw new Error("maxToolCalls get trap invoked."); });
    const options = new Proxy({ sessionId: "session-a", maxToolCalls: 1 }, {
      get: (target, key, receiver) => key === "maxToolCalls" ? getMaxToolCalls() : Reflect.get(target, key, receiver)
    });

    await expect(swarm.run("Hello", options)).resolves.toMatchObject({ content: "done", agentId: "main" });
    expect(getMaxToolCalls).not.toHaveBeenCalled();
    expect(run.mock.calls[0]![1].maxToolCalls).toBe(1);
    expect(store.set).toHaveBeenCalledExactlyOnceWith(sessionKey("session-a"), "main");
  });

  it("forwards tenant and user scopes declared by a class getter, and refuses get-trap-only scopes", async () => {
    const { swarm, run } = setup();
    class Options { readonly sessionId = "session-a"; get orgId() { return "org-a"; } get userId() { return "user-a"; } }
    await swarm.run("Hello", new Options() as unknown as Parameters<typeof swarm.run>[1]);
    expect(run.mock.calls[0]?.[1]).toMatchObject({ sessionId: "session-a", orgId: "org-a", userId: "user-a", agentId: "main" });
    const trap = new Proxy({ sessionId: "session-b" }, { get: (target, key) => key === "orgId" ? "org-x" : Reflect.get(target, key) });
    await expect(swarm.run("Hello", trap as Parameters<typeof swarm.run>[1])).rejects.toThrow(TypeError);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
