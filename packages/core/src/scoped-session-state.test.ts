import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { ownField } from "./own-fields.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import type { AgentSpec, JsonValue, ModelStreamEvent, RunInput, ToolExecutionContext } from "./types.js";

const identity = { appId: "state-app", userId: "u1", sessionId: "s1" };
const spec: AgentSpec = {
  id: "state-agent", name: "State agent", instructions: "Use the state tool.",
  model: "state-model", tools: ["state_tool"], sandbox: { mode: "none" }
};
const invoke = (id = "call-1"): ScriptedTurn => ({
  toolCalls: [{ id, name: "state_tool", arguments: {} }]
});
const input = (sessionId = "s1", userId = "u1"): RunInput => ({ input: "state", sessionId, userId });

function fixture(
  execute: (context: ToolExecutionContext) => Promise<JsonValue> | JsonValue,
  turns: readonly ScriptedTurn[],
  options: core.OmegaRuntimeOptions = {}
) {
  const store = new core.InMemoryScopedSessionStateStore();
  const provider = scriptedModel({ id: spec.model, turns });
  const tool = core.defineTool({
    name: "state_tool", description: "Read or write invocation state.", inputSchema: {},
    execute: (_args: unknown, context) => execute(context)
  });
  const runtime = new core.OmegaRuntime({
    providers: new core.ProviderRegistry().register(provider),
    tools: new core.ToolRegistry().register(tool),
    sessionState: store, sessionStateAppId: identity.appId,
    autoTracing: false, contextCapture: "off", ...options,
    middleware: [
      { name: "surface-test-tool-errors", afterTool: (result) => { expect(result.ok, result.error).toBe(true); } },
      ...(options.middleware ?? [])
    ]
  });
  return { runtime, store, provider, tool };
}

function view(store = new core.InMemoryScopedSessionStateStore(), ids: core.ScopedSessionStateIdentity = identity) {
  return new core.ScopedSessionState(store, ids);
}

describe("scoped session state", () => {
  it("persists unprefixed keys only in the same session", async () => {
    let count = 0;
    const seen: (JsonValue | undefined)[] = [];
    const { runtime } = fixture(async ({ state }) => {
      seen.push(await state!.get("count"));
      if (count++ === 0) state!.set("count", 7);
      return null;
    }, [invoke(), "done", invoke(), "done", invoke(), "done"]);
    await runtime.run(spec, input());
    await runtime.run(spec, input());
    await runtime.run(spec, input("s2"));
    expect(seen).toEqual([undefined, 7, undefined]);
  });

  it("shares user keys across sessions but not users", async () => {
    const seen: (JsonValue | undefined)[] = [];
    const { runtime } = fixture(async ({ state }) => {
      seen.push(await state!.get("user:theme"));
      if (seen.length === 1) state!.set("user:theme", "dark");
      return null;
    }, [invoke(), "done", invoke(), "done", invoke(), "done"]);
    await runtime.run(spec, input());
    await runtime.run(spec, input("s2"));
    await runtime.run(spec, input("s3", "u2"));
    expect(seen).toEqual([undefined, "dark", undefined]);
  });

  it("shares app keys across users and sessions but not apps", async () => {
    const seen: (JsonValue | undefined)[] = [];
    const { runtime, store } = fixture(async ({ state }) => {
      seen.push(await state!.get("app:language"));
      state!.set("app:language", "en");
      return null;
    }, [invoke(), "done", invoke(), "done"]);
    await runtime.run(spec, input());
    await runtime.run(spec, input("s2", "u2"));
    expect(seen).toEqual([undefined, "en"]);
    expect(await view(store, { ...identity, appId: "other-app" }).get("app:language")).toBeUndefined();
  });

  const tenantPairs: {
    name: string;
    first: Pick<RunInput, "orgId" | "workspaceId">;
    second: Pick<RunInput, "orgId" | "workspaceId">;
  }[] = [
    { name: "across organizations", first: { orgId: "org-A", workspaceId: "X" }, second: { orgId: "org-B", workspaceId: "X" } },
    { name: "across workspaces", first: { orgId: "org-A", workspaceId: "X" }, second: { orgId: "org-A", workspaceId: "Y" } },
    { name: "with an absent organization", first: { workspaceId: "X" }, second: { orgId: "org-A", workspaceId: "X" } },
    { name: "with an absent workspace", first: { orgId: "org-A" }, second: { orgId: "org-A", workspaceId: "X" } }
  ];
  it.each(tenantPairs)("isolates user and session reads, writes and deletes $name", async ({ first, second }) => {
    let step = 0;
    const seen: (JsonValue | undefined)[][] = [];
    const { runtime } = fixture(async ({ state }) => {
      seen.push(await Promise.all([state!.get("user:profile"), state!.get("count")]));
      for (const key of ["user:profile", "count"]) {
        if (step === 0) state!.set(key, "first");
        if (step === 1) state!.set(key, "second");
        if (step === 3 || step === 4) state!.delete(key);
      }
      step++;
      return null;
    }, Array.from({ length: 7 }, () => [invoke(), "done"] as const).flat());
    // The same runtime, user and session are reused; only the checked tenant ids change.
    for (const tenant of [first, second, first, second, first, second, first]) {
      await runtime.run(spec, { ...input(), ...tenant });
    }
    expect(seen).toEqual([
      [undefined, undefined], [undefined, undefined], ["first", "first"],
      ["second", "second"], ["first", "first"], [undefined, undefined], [undefined, undefined]
    ]);
  });

  it("shares app state across workspaces but isolates organizations including the absent organization", async () => {
    let step = 0;
    const seen: (JsonValue | undefined)[] = [];
    const { runtime } = fixture(async ({ state }) => {
      seen.push(await state!.get("app:language"));
      if (step === 0) state!.set("app:language", "en");
      if (step === 2) state!.set("app:language", "fr");
      if (step === 4) state!.delete("app:language");
      step++;
      return null;
    }, Array.from({ length: 7 }, () => [invoke(), "done"] as const).flat());
    for (const tenant of [
      { orgId: "org-A", workspaceId: "X" }, { orgId: "org-A", workspaceId: "Y" },
      { orgId: "org-B", workspaceId: "X" }, { workspaceId: "X" },
      { orgId: "org-B", workspaceId: "Y" }, { orgId: "org-A", workspaceId: "X" },
      { orgId: "org-B", workspaceId: "X" }
    ]) await runtime.run(spec, { ...input(), ...tenant });
    expect(seen).toEqual([undefined, "en", undefined, undefined, "fr", "en", undefined]);
  });

  it("passes the first checked tenant snapshot to state and journal when later identity reads change", async () => {
    let orgReads = 0;
    const journal = { store: new core.InMemoryOmegaDurableTaskJournalStore(), runId: "state-journal", epochId: "state-epoch" };
    const seen: (JsonValue | undefined)[] = [];
    const { runtime, store } = fixture(async ({ state }) => {
      const profile = await state!.get("user:profile");
      seen.push(profile);
      state!.set("count", 1);
      return profile ?? null;
    }, [invoke(), "done", invoke(), "done"], { journal });
    const firstIdentity = { ...identity, orgId: "org-A", workspaceId: "X" };
    const secondIdentity = { ...firstIdentity, orgId: "org-B" };
    await store.set("user", firstIdentity, "profile", "profile-A");
    await store.set("user", secondIdentity, "profile", "profile-B");
    const commit = vi.spyOn(store, "commit");
    const first = await runtime.run(spec, {
      ...input(), workspaceId: "X",
      get orgId() { return ++orgReads === 1 ? "org-A" : "org-B"; }
    });
    const [entry] = await journal.store.list({ taskId: journal.runId });
    const second = await runtime.run(spec, { ...input(), orgId: "org-B", workspaceId: "X" });
    expect(first.toolResults[0]?.content).toBe("profile-A");
    expect(second.toolResults[0]?.content).toBe("profile-B");
    expect(second.toolResults[0]?.metadata?.replayed).toBeUndefined();
    expect(seen).toEqual(["profile-A", "profile-B"]);
    expect(entry?.metadata?.tenancy).toEqual({ orgId: "org-A", ownerId: "u1", workspaceId: "X", sessionId: "s1" });
    expect(await journal.store.list({ taskId: journal.runId })).toHaveLength(2);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls[0]![0][0]!.identity).toEqual(firstIdentity);
    expect(commit.mock.calls[1]![0][0]!.identity).toEqual(secondIdentity);
  });

  it.each(["userId", "workspaceId", "sessionId"] as const)("journals the checked %s without rereading its getter", async (field) => {
    let reads = 0;
    const journal = { store: new core.InMemoryOmegaDurableTaskJournalStore(), runId: "identity-journal" };
    const { runtime, store } = fixture(({ state }) => { state!.set("count", true); return null; }, [invoke(), "done"], { journal });
    const commit = vi.spyOn(store, "commit");
    const current: RunInput = { ...input(), orgId: "org-A", workspaceId: "X" };
    Object.defineProperty(current, field, { enumerable: true, get: () => ++reads === 1 ? "checked" : "changed" });
    await runtime.run(spec, current);
    const [entry] = await journal.store.list({ taskId: journal.runId });
    expect(entry?.metadata?.tenancy).toEqual({
      orgId: "org-A", ownerId: "u1", workspaceId: "X", sessionId: "s1",
      [field === "userId" ? "ownerId" : field]: "checked"
    });
    expect(commit.mock.calls[0]![0][0]!.identity).toEqual({ ...identity, orgId: "org-A", workspaceId: "X", [field]: "checked" });
    expect(reads).toBe(1);
  });

  it("keeps runJson repair journal sessions mapped to the caller while reading scoped state", async () => {
    let executions = 0;
    const { store, provider, tool } = fixture(async ({ state }) => {
      executions++;
      return (await state!.get("user:profile")) ?? null;
    }, [invoke(), "not JSON", invoke(), '{"ok":true}', invoke(), "not JSON", invoke(), '{"ok":true}']);
    const journal = { store: new core.InMemoryOmegaDurableTaskJournalStore(), runId: "state-json-journal" };
    const app = core.createOmega({
      agents: [spec], providers: [provider], tools: [tool], journal,
      sessionState: store, sessionStateAppId: identity.appId, autoTracing: false
    });
    await store.set("user", { ...identity, orgId: "org-A", workspaceId: "X" }, "profile", "profile-A");
    const run = () => app.runJson("state", { userId: "u1", orgId: "org-A", workspaceId: "X", output: { type: "object" }, maxRepairs: 1 });
    const first = await run();
    const retry = await run();
    expect([first.repairs, retry.repairs]).toEqual([1, 1]);
    expect(first.run.toolResults[0]?.content).toBe("profile-A");
    expect(retry.run.toolResults[0]?.content).toBe("profile-A");
    expect(retry.run.toolResults[0]?.metadata?.replayed).toBe(true);
    expect(executions).toBe(2);
    expect((await journal.store.list({ taskId: journal.runId })).map((entry) => entry.metadata?.tenancy)).toEqual([
      { orgId: "org-A", ownerId: "u1", workspaceId: "X" },
      { orgId: "org-A", ownerId: "u1", workspaceId: "X" }
    ]);
  });

  it("ignores inherited tenant ids in state views and direct store operations", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    const tenant = { ...identity, orgId: "org-A", workspaceId: "X" };
    let inheritedReads = 0;
    const inherited = Object.assign(Object.create({
      get orgId() { inheritedReads++; return "org-A"; },
      get workspaceId() { inheritedReads++; return "X"; }
    }), identity) as core.ScopedSessionStateIdentity;
    for (const scope of ["app", "user", "session"] as const) {
      const key = scope === "session" ? "value" : `${scope}:value`;
      await store.set(scope, tenant, "value", "tenant");
      const state = view(store, inherited);
      expect(await state.get(key)).toBeUndefined();
      state.set(key, "unscoped");
      await state.flush();
      expect(await store.get(scope, inherited, "value")).toBe("unscoped");
      expect(await store.get(scope, tenant, "value")).toBe("tenant");
      await store.delete(scope, inherited, "value");
      expect(await store.get(scope, tenant, "value")).toBe("tenant");
    }
    expect(inheritedReads).toBe(0);
  });

  it("keeps temp keys within one invocation and closes captured views", async () => {
    let captured: core.ScopedSessionStateView | undefined;
    const seen: (JsonValue | undefined)[] = [];
    const { runtime, store } = fixture(async ({ state }) => {
      captured = state;
      seen.push(await state!.get("temp:scratch"));
      state!.set("temp:scratch", "here");
      expect(await state!.get("temp:scratch")).toBe("here");
      return null;
    }, [invoke(), "done", invoke(), "done"]);
    const commit = vi.spyOn(store, "commit");
    await runtime.run(spec, input());
    expect(() => captured!.set("temp:late", true)).toThrow(core.ScopedSessionStateError);
    await runtime.run(spec, input());
    expect(seen).toEqual([undefined, undefined]);
    expect(commit).not.toHaveBeenCalled();
  });

  it("shows pending writes to later tool calls and commits one delta", async () => {
    let calls = 0;
    const seen: (JsonValue | undefined)[] = [];
    const { runtime, store } = fixture(async ({ state }) => {
      seen.push(await state!.get("count"));
      state!.set("count", ++calls);
      expect(await store.get("session", identity, "count")).toBeUndefined();
      return null;
    }, [invoke("first"), invoke("second"), "done"]);
    const commit = vi.spyOn(store, "commit");
    await runtime.run(spec, input());
    expect(seen).toEqual([undefined, 1]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]![0]).toHaveLength(1);
    expect(await store.get("session", identity, "count")).toBe(2);
  });

  it("commits nothing when a later model call fails", async () => {
    const { runtime, store } = fixture(({ state }) => {
      state!.set("count", 1);
      state!.set("user:theme", "dark");
      state!.set("app:language", "en");
      return null;
    }, [invoke(), new Error("scripted failure")]);
    const commit = vi.spyOn(store, "commit");
    await expect(runtime.run(spec, input())).rejects.toThrow("scripted failure");
    expect(commit).not.toHaveBeenCalled();
    for (const key of ["count", "user:theme", "app:language"]) {
      expect(await view(store).get(key)).toBeUndefined();
    }
  });

  it("commits nothing when sandbox cleanup fails after the answer", async () => {
    const { runtime, store } = fixture(({ state }) => {
      state!.set("count", 1);
      return null;
    }, [invoke(), "done"], {
      disposeSandboxAfterRun: true,
      sandboxFactory: async () => ({
        mode: "none", run: async () => { throw new Error("unused"); },
        readFile: async () => { throw new Error("unused"); },
        writeFile: async () => { throw new Error("unused"); },
        listFiles: async () => { throw new Error("unused"); },
        dispose: async () => { throw new Error("cleanup failed"); }
      })
    });
    await expect(runtime.run(spec, input())).rejects.toThrow("runtime sandbox cleanup failed");
    expect(await store.get("session", identity, "count")).toBeUndefined();
  });

  it("preserves only an explicit host flush when a later callback fails", async () => {
    const { runtime, store } = fixture(({ state }) => {
      state!.set("checkpoint", 1);
      state!.set("temp:checkpoint", 1);
      return null;
    }, [invoke(), "done"]);
    await expect(runtime.run(spec, input(), {
      onToolResult: async (_result, context) => {
        await context.state!.flush();
        context.state!.set("checkpoint", 2);
        throw new Error("host stopped");
      }
    })).rejects.toThrow("host stopped");
    expect(await store.get("session", identity, "checkpoint")).toBe(1);
    expect(await view(store).get("temp:checkpoint")).toBeUndefined();
  });

  it("exposes the same view to tools and callbacks without replacing middleware state", async () => {
    let callbackState: core.ScopedSessionStateView | undefined;
    const { runtime, store } = fixture(async (context) => {
      expect(context.state).toBe(callbackState);
      expect(context.sessionState).toBe(context.state);
      expect(await context.state!.get("from-middleware")).toBe(true);
      return null;
    }, [invoke(), "done"], {
      middleware: [{
        name: "state-hook",
        beforeModel: (_request, context) => {
          expect(context.state).toBeInstanceOf(Map);
          context.state.set("cache", "untouched");
          context.sessionState!.set("from-middleware", true);
        }
      }]
    });
    await runtime.run(spec, input(), {
      onModelResponse: (_response, context) => { callbackState = context.state; }
    });
    expect(await store.get("session", identity, "from-middleware")).toBe(true);
  });

  it("rejects user writes without userId with a typed error in tools", async () => {
    let caught: unknown;
    const { runtime, store } = fixture(({ state }) => {
      try { state!.set("user:theme", "dark"); } catch (error) { caught = error; }
      return null;
    }, [invoke(), "done"]);
    await runtime.run(spec, { input: "state", sessionId: "s1" });
    expect(caught).toBeInstanceOf(core.ScopedSessionStateError);
    expect(caught).toMatchObject({ code: "MISSING_IDENTITY", scope: "user" });
    expect(await store.get("user", identity, "theme")).toBeUndefined();
  });

  it("rejects session writes without an explicit sessionId instead of writing globally", async () => {
    let caught: unknown;
    const { runtime } = fixture(({ state }) => {
      try { state!.set("count", 1); } catch (error) { caught = error; }
      return null;
    }, [invoke(), "done"]);
    await runtime.run(spec, { input: "state", userId: "u1" });
    expect(caught).toBeInstanceOf(core.ScopedSessionStateError);
    expect(caught).toMatchObject({ code: "MISSING_IDENTITY", scope: "session" });
  });

  it("refuses reserved keys before any state mutation", async () => {
    const state = view();
    for (const key of ["__proto__", "constructor", "app:__proto__", "user:constructor", "temp:__proto__"]) {
      expect(() => state.set(key, "no")).toThrow(core.ScopedSessionStateError);
      expect(() => state.delete(key)).toThrow(core.ScopedSessionStateError);
    }
    await expect(state.get("__proto__")).rejects.toMatchObject({ code: "INVALID_KEY" });
  });

  it("rejects non JSON values and bounds encoded value size", () => {
    const state = view();
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    for (const value of [undefined, NaN, Infinity, 1n, () => 1, new Date(), { bad: undefined }, cycle]) {
      expect(() => state.set("value", value as JsonValue)).toThrow(core.ScopedSessionStateError);
    }
    expect(() => state.set("value", "x".repeat(65_536))).toThrow(core.ScopedSessionStateError);
    state.set("value", { ok: [null, false, 0, ""], "": "valid JSON property" });
  });

  it("does not read inherited identities or value properties", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    const state = view(store, { appId: identity.appId });
    const inherited = Object.create({ userId: "u1" }) as core.ScopedSessionStateIdentity;
    Object.defineProperty(inherited, "appId", { value: identity.appId });
    expect(() => view(store, inherited).set("user:x", 1)).toThrow(core.ScopedSessionStateError);
    expect(await state.get("user:x")).toBeUndefined();
    const value = Object.create({ hidden: true }) as JsonValue;
    expect(() => state.set("app:value", value)).toThrow(core.ScopedSessionStateError);
    let getterCalls = 0;
    const accessor = Object.defineProperty({}, "x", { enumerable: true, get: () => ++getterCalls });
    expect(() => state.set("app:value", accessor)).toThrow(core.ScopedSessionStateError);
    expect(getterCalls).toBe(0);
  });

  it("copies JSON at both write and read boundaries", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    const state = view(store);
    const value = { items: [1] };
    state.set("value", value);
    value.items.push(2);
    const pending = await state.get("value") as typeof value;
    pending.items.push(3);
    await state.flush();
    const committed = await state.get("value") as typeof value;
    committed.items.push(4);
    expect(await store.get("session", identity, "value")).toEqual({ items: [1] });
  });

  it("buffers deletes and discards a failed invocation's deletion", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    await store.set("session", identity, "value", null);
    const state = view(store);
    expect(await state.get("value")).toBeNull();
    state.delete("value");
    expect(await state.get("value")).toBeUndefined();
    expect(await store.get("session", identity, "value")).toBeNull();
    state.discard();
    expect(await view(store).get("value")).toBeNull();
    const next = view(store);
    next.delete("value");
    await next.flush();
    expect(await store.get("session", identity, "value")).toBeUndefined();
  });

  it("validates an entire store delta before applying any entry", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    await expect(store.commit([
      { scope: "session", identity, key: "good", operation: "set", value: 1 },
      { scope: "session", identity, key: "constructor", operation: "set", value: 2 }
    ])).rejects.toBeInstanceOf(core.ScopedSessionStateError);
    expect(await store.get("session", identity, "good")).toBeUndefined();
    const sparse = new Array<core.ScopedSessionStateChange>(2);
    sparse[0] = { scope: "session", identity, key: "good", operation: "set", value: 1 };
    await expect(store.commit(sparse)).rejects.toThrow();
    expect(await store.get("session", identity, "good")).toBeUndefined();
    await store.set("app", identity, "good", 3);
    await store.delete("app", identity, "good");
    expect(await store.get("app", identity, "good")).toBeUndefined();
  });

  it("rejects a run when its atomic state commit fails", async () => {
    const { runtime, store } = fixture(({ state }) => {
      state!.set("value", true);
      return null;
    }, [invoke(), "done"]);
    vi.spyOn(store, "commit").mockRejectedValue(new Error("store unavailable"));
    await expect(runtime.run(spec, input())).rejects.toThrow("store unavailable");
    expect(await store.get("session", identity, "value")).toBeUndefined();
  });

  it("retracts an accepted provisional outcome exactly once when state commit rejects", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    const commit = vi.spyOn(store, "commit");
    const answer = "Fixture answer.";
    const events: { event: ModelStreamEvent; turn: number; provisional: boolean | undefined }[] = [];
    let visible = "", beforeVerdict = "", beforeCommit = "";
    let verifications = 0, callbacks = 0;
    commit.mockImplementation(async () => { beforeCommit = visible; throw new Error("store unavailable"); });
    const runtime = new core.OmegaRuntime({
      providers: new core.ProviderRegistry().register(scriptedModel({ id: spec.model, turns: [answer], stream: true })),
      sessionState: store, sessionStateAppId: identity.appId,
      autoTracing: false, contextCapture: "off", streaming: "required",
      adversarialVerify: {
        maxRetries: 0, exhaustion: "fail_closed",
        verifier: { async verify() {
          verifications++;
          beforeVerdict = visible;
          return { protocol: core.OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
        } }
      }
    });
    await expect(runtime.run({ ...spec, tools: [] }, input(), {
      streamReadOnlyVerificationTurns: true,
      onModelResponse: (_response, context) => { callbacks++; context.state!.set("app:answer", answer); },
      onModelStreamEvent: (event, context) => {
        events.push({ event: structuredClone(event), turn: ownField(context, "turn") ?? -1, provisional: ownField(context, "provisional") });
        if (event.kind === "model.stream.retracted") visible = "";
        else if (event.kind === "model.stream.delta" && typeof event.content === "string") visible += event.content;
      }
    })).rejects.toThrow("store unavailable");
    expect(verifications).toBe(1);
    expect(callbacks).toBe(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]![0]).toEqual([{ scope: "app", identity, key: "answer", operation: "set", value: answer }]);
    expect(await store.get("app", identity, "answer")).toBeUndefined();
    expect(beforeVerdict).toBe(answer);
    expect(beforeCommit).toBe(answer);
    const deltas = events.filter(({ event }) => event.kind === "model.stream.delta");
    const removed = events.filter(({ event }) => event.kind === "model.stream.retracted");
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every(({ provisional }) => provisional === true)).toBe(true);
    expect(removed).toHaveLength(1);
    expect(removed[0]?.turn).toBe(0);
    expect(removed[0]?.provisional).toBeUndefined();
    expect(removed[0]?.event).toMatchObject({ metadata: { turn: 0, reason: "run_failed", verdict: "unavailable" } });
    expect(events.at(-1)?.event.kind).toBe("model.stream.retracted");
    expect(visible).toBe("");
  });

  it("keeps a successfully persisted verifier outcome when cancellation arrives during commit", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    const persist = store.commit.bind(store);
    const controller = new AbortController();
    vi.spyOn(store, "commit").mockImplementation(async (delta) => {
      await persist(delta);
      controller.abort(new Error("cancelled after persistence"));
    });
    const events: ModelStreamEvent[] = [];
    const runtime = new core.OmegaRuntime({
      providers: new core.ProviderRegistry().register(scriptedModel({ id: spec.model, turns: ["Stored."], stream: true })),
      sessionState: store, sessionStateAppId: identity.appId,
      autoTracing: false, contextCapture: "off", streaming: "required",
      adversarialVerify: {
        maxRetries: 0, exhaustion: "fail_closed",
        verifier: { async verify() {
          return { protocol: core.OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
        } }
      }
    });
    const result = await runtime.run({ ...spec, tools: [] }, { ...input(), signal: controller.signal }, {
      streamReadOnlyVerificationTurns: true,
      onModelResponse: (_response, context) => { context.state!.set("app:answer", "Stored."); },
      onModelStreamEvent: (event) => { events.push(structuredClone(event)); }
    });
    expect(controller.signal.aborted).toBe(true);
    expect(result.content).toBe("Stored.");
    expect(await store.get("app", identity, "answer")).toBe("Stored.");
    expect(events.some((event) => event.kind === "model.stream.delta")).toBe(true);
    expect(events.filter((event) => event.kind === "model.stream.retracted")).toHaveLength(0);
  });

  it("passes the state store through createOmega and session runs", async () => {
    const seen: (JsonValue | undefined)[] = [];
    const { store, provider, tool } = fixture(async ({ state }) => {
      seen.push(await state!.get("app:ready"));
      state!.set("app:ready", true);
      return null;
    }, [invoke(), "done", invoke(), "done"]);
    const app = core.createOmega({
      agents: [spec], providers: [provider], tools: [tool],
      sessionState: store, sessionStateAppId: identity.appId, autoTracing: false
    });
    await app.session({ userId: "u1" }).run("state");
    await app.session({ userId: "u2" }).run("state");
    expect(seen).toEqual([undefined, true]);
  });

  it("keeps default app identities isolated when a store is reused", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    const seen: (JsonValue | undefined)[] = [];
    for (let index = 0; index < 2; index += 1) {
      const { runtime } = fixture(async ({ state }) => {
        seen.push(await state!.get("app:value"));
        state!.set("app:value", true);
        return null;
      }, [invoke(), "done"], { sessionState: store, sessionStateAppId: undefined });
      await runtime.run(spec, input());
    }
    expect(seen).toEqual([undefined, undefined]);
  });

  it("keeps simultaneous invocation buffers isolated until commit", async () => {
    const store = new core.InMemoryScopedSessionStateStore();
    const first = view(store), second = view(store);
    first.set("count", 1);
    second.set("other", 2);
    expect(await second.get("count")).toBeUndefined();
    expect(await first.get("other")).toBeUndefined();
    await first.flush();
    expect(await second.get("count")).toBe(1);
    await second.flush();
    expect(await view(store).get("count")).toBe(1);
    expect(await view(store).get("other")).toBe(2);
  });

  it("discards pending state on cancellation", async () => {
    const controller = new AbortController();
    const { runtime, store } = fixture(({ state }) => {
      state!.set("count", 1);
      controller.abort(new Error("cancelled state run"));
      return null;
    }, [invoke(), "done"]);
    await expect(runtime.run(spec, { ...input(), signal: controller.signal })).rejects.toThrow("cancelled state run");
    expect(await store.get("session", identity, "count")).toBeUndefined();
  });

  it("leaves no-store contexts and baseline output unchanged", async () => {
    async function run(explicitUndefined: boolean) {
      const provider = scriptedModel({ id: spec.model, turns: [invoke(), "same answer"] });
      const runtime = new core.OmegaRuntime({
        providers: new core.ProviderRegistry().register(provider), autoTracing: false, contextCapture: "off",
        tools: new core.ToolRegistry().register(core.defineTool({
          name: "state_tool", description: "Baseline.", inputSchema: {},
          execute: (_args: unknown, context) => {
            expect(Object.hasOwn(context, "state")).toBe(false);
            expect(Object.hasOwn(context, "sessionState")).toBe(false);
            return { same: true };
          }
        })),
        ...(explicitUndefined ? { sessionState: undefined } : {})
      });
      const output = await runtime.run(spec, input(), {
        onModelResponse: (_response, context) => {
          expect(Object.hasOwn(context, "state")).toBe(false);
          expect(Object.hasOwn(context, "sessionState")).toBe(false);
        }
      });
      expect(output.toolResults[0]!.ok).toBe(true);
      // Run/trace ids and captured learning-item ids (crypto.randomUUID) are intentionally fresh;
      // compare every other output byte.
      const { id: _id, traceId: _traceId, ...stable } = output;
      return JSON.stringify({ ...stable, learningItems: stable.learningItems.map(({ id: _itemId, ...item }) => item) });
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2023-11-14T22:13:20.000Z"));
    try { expect(await run(false)).toBe(await run(true)); }
    finally { vi.useRealTimers(); }
  });
});
