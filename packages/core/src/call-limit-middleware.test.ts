import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { createComposedToolFromProposal, OMEGA_TOOL_COMPOSITION_PROTOCOL } from "./tool-composition.js";
import { OmegaRunLimitExceededError, type RuntimeMiddleware } from "./runtime-middleware.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import type { CallLimitStore } from "./call-limit-middleware.js";
import { InMemoryByteStore, KeyValueStoreError, LocalFileStore, type ByteStore } from "./kv-stores.js";
import type { ToolCall } from "./types.js";

// Load inside each test so the tests-only RED collects every case before the missing module fails.
async function load() {
  const path = "./call-limit-middleware.js";
  return await import(/* @vite-ignore */ path) as typeof import("./call-limit-middleware.js");
}
const call = (id: string, name = "lookup"): ToolCall => ({ id, name, arguments: {} });
const turn = (id: string, name = "lookup"): ScriptedTurn => ({ toolCalls: [call(id, name)] });
function setup(middleware: readonly RuntimeMiddleware[], turns: readonly ScriptedTurn[] = ["Done."]) {
  const model = scriptedModel({ id: "call-limit-model", turns });
  const ran: string[] = [];
  const tools = ["lookup", "other"].map((name) => defineTool({
    name, description: "Return a deterministic result.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() { ran.push(name); return "result"; }
  }));
  const app = createOmega({
    providers: [model], tools, middleware, maxTurns: 10,
    agents: [agent({
      id: "limited", name: "Limited", instructions: "Use the requested tools, then finish.",
      model: model.id, tools: ["lookup", "other"], sandbox: { mode: "none" }
    })]
  });
  return { app, model, ran };
}
function recordingStore() {
  const values = new Map<string, number>();
  const reads: string[] = [];
  const writes: [string, number][] = [];
  const store: CallLimitStore = {
    async get(key) { reads.push(key); await Promise.resolve(); return values.get(key); },
    async set(key, value) { await Promise.resolve(); writes.push([key, value]); values.set(key, value); }
  };
  return { store, values, reads, writes };
}

describe("named call-limit middleware", () => {
  it("stops the N+1 model call before it reaches the provider", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app, model, ran } = setup([modelCallLimitMiddleware({ runLimit: 2, exitBehavior: "end" })], [turn("a"), turn("b"), "Done."]);
    await expect(app.run("Loop.")).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 2, attempted: 3 });
    expect(model.calls).toBe(2);
    expect(ran).toEqual(["lookup", "lookup"]);
  });

  it("resets the model run count for a new run of the same session", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app, model } = setup([modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "end" })], ["First.", "Second."]);
    const session = app.session({ id: "same-session" });
    const first = await session.run("One.");
    const second = await session.run("Two.");
    expect(first.id).not.toBe(second.id);
    expect([first.content, second.content]).toEqual(["First.", "Second."]);
    expect(model.calls).toBe(2);
  });

  it("keeps a model thread count across runs and isolates another session", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app, model } = setup([modelCallLimitMiddleware({ runLimit: 1, threadLimit: 2, exitBehavior: "end" })], ["One.", "Two.", "Other."]);
    const session = app.session({ id: "shared" });
    await expect(session.run("One.")).resolves.toMatchObject({ content: "One." });
    await expect(session.run("Two.")).resolves.toMatchObject({ content: "Two." });
    await expect(session.run("Three.")).rejects.toMatchObject({ limit: 2, attempted: 3 });
    await expect(app.session({ id: "other" }).run("Hello.")).resolves.toMatchObject({ content: "Other." });
    expect(model.calls).toBe(3);
  });

  it("counts only toolName and refuses its next call before execution", async () => {
    const { toolCallLimitMiddleware } = await load();
    const { app, model, ran } = setup([toolCallLimitMiddleware({ toolName: "lookup", runLimit: 1, exitBehavior: "end" })], [
      turn("a", "other"), turn("b"), turn("c", "other"), turn("d"), "Done."
    ]);
    await expect(app.run("Use both tools.")).rejects.toMatchObject({
      code: "OMEGA_TOOL_CALL_LIMIT", toolName: "lookup", limit: 1, attempted: 2
    });
    expect(ran).toEqual(["other", "lookup", "other"]);
    expect(model.calls).toBe(4);
  });

  it.each(["error", "end"] as const)("a nested composite tool that exceeds a tool run limit rejects app.run with the typed error and dispatches no further model request (%s)", async (exitBehavior) => {
    const { toolCallLimitMiddleware, CallLimitExceededError } = await load();
    const limit = toolCallLimitMiddleware({ toolName: "lookup", runLimit: 1, exitBehavior });
    let refusal: unknown;
    const middleware: RuntimeMiddleware = {
      ...limit,
      async beforeTool(nestedCall, context) {
        try { await limit.beforeTool?.(nestedCall, context); }
        catch (error) { refusal = error; throw error; }
      }
    };
    const ran: string[] = [];
    const lookup = defineTool({
      name: "lookup", description: "Return a deterministic lookup result.",
      inputSchema: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
      async execute() { ran.push("lookup"); return { value: "result" }; }
    });
    const registry = new ToolRegistry();
    registry.register(lookup);
    const composite = createComposedToolFromProposal({
      protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL, status: "proposed",
      taskNeed: { description: "Look up twice.", requiredCapabilityTags: ["first", "second"] },
      composedName: "lookup_twice", composedDescription: "Run two nested lookups.",
      componentToolIds: ["lookup", "lookup"],
      dataflow: [
        { stepIndex: 0, sourceToolId: "lookup", sourceOutputKey: "value", targetToolId: "lookup", targetInputKey: "value", satisfiedCapability: "first" },
        { stepIndex: 1, sourceToolId: "lookup", sourceOutputKey: "value", satisfiedCapability: "second" }
      ],
      implementationRef: "deterministic-call-limit-fixture", verified: false, trusted: false,
      requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
    }, registry);
    const model = scriptedModel({ id: "nested-call-limit-model", turns: [turn("outer", composite.name), turn("fresh"), "Recovered."] });
    const app = createOmega({
      providers: [model], tools: [lookup, composite], middleware: [middleware], maxTurns: 10,
      agents: [agent({
        id: "limited", name: "Limited", instructions: "Run the composite, then finish.",
        model: model.id, tools: [lookup.name, composite.name], sandbox: { mode: "none" }
      })]
    });
    const runOptions = { sessionId: "nested-limit-session" };
    const result = app.run("Look up twice.", runOptions);
    await expect(result).rejects.toBeInstanceOf(exitBehavior === "error" ? CallLimitExceededError : OmegaRunLimitExceededError);
    await expect(result).rejects.toBe(refusal);
    expect(ran).toEqual(["lookup"]);
    expect(model.calls).toBe(1);
    if (exitBehavior === "end") {
      expect(refusal).toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", toolName: "lookup", limit: 1, attempted: 2 });
    }
    await expect(app.run("Start a fresh run.", runOptions)).resolves.toMatchObject({ content: "Recovered." });
    expect(ran).toEqual(["lookup", "lookup"]);
    expect(model.calls).toBe(3);
  });

  it("counts all tools together when toolName is absent", async () => {
    const { toolCallLimitMiddleware } = await load();
    const { app, ran } = setup([toolCallLimitMiddleware({ runLimit: 1, exitBehavior: "end" })], [turn("a"), turn("b", "other"), "Done."]);
    await expect(app.run("Use both tools.")).rejects.toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", toolName: "*", attempted: 2 });
    expect(ran).toEqual(["lookup"]);
  });

  it("resets tool run counts but keeps the tool thread count across runs", async () => {
    const { toolCallLimitMiddleware } = await load();
    const { app, ran } = setup([toolCallLimitMiddleware({ runLimit: 1, threadLimit: 2, exitBehavior: "end" })], [
      turn("a"), "One.", turn("b"), "Two.", turn("c"), turn("d"), "Other."
    ]);
    const session = app.session({ id: "shared" });
    await expect(session.run("One.")).resolves.toMatchObject({ content: "One." });
    await expect(session.run("Two.")).resolves.toMatchObject({ content: "Two." });
    await expect(session.run("Three.")).rejects.toMatchObject({ limit: 2, attempted: 3 });
    await expect(app.session({ id: "other" }).run("Other.")).resolves.toMatchObject({ content: "Other." });
    expect(ran).toEqual(["lookup", "lookup", "lookup"]);
  });

  it.each(["model", "tool"] as const)("error mode throws a fixed payload-free CallLimitExceededError for %s", async (kind) => {
    const api = await load();
    const middleware = kind === "model" ? api.modelCallLimitMiddleware : api.toolCallLimitMiddleware;
    const { app, model, ran } = setup([middleware({ runLimit: 1, exitBehavior: "error" })], [turn("a"), turn("b"), "Done."]);
    const error: unknown = await app.run("Private request that must not appear in the error.").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(api.CallLimitExceededError);
    expect(error).not.toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ name: "CallLimitExceededError", message: "Call limit reached." });
    expect(Object.keys(error as Error)).toEqual(["name"]);
    expect(model.calls).toBe(kind === "model" ? 1 : 2);
    expect(ran).toEqual(["lookup"]);
  });

  it.each(["model", "tool"] as const)("end mode uses the documented typed refusal fallback for %s", async (kind) => {
    const api = await load();
    const middleware = kind === "model" ? api.modelCallLimitMiddleware : api.toolCallLimitMiddleware;
    const { app } = setup([middleware({ runLimit: 1, exitBehavior: "end" })], [turn("a"), turn("b"), "Done."]);
    const error: unknown = await app.run("Loop.").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({
      code: kind === "model" ? "OMEGA_MODEL_CALL_LIMIT" : "OMEGA_TOOL_CALL_LIMIT",
      limit: 1, attempted: 2, message: "Call limit reached; this call was not started."
    });
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid run and thread limits: %s", async (limit) => {
    const api = await load();
    for (const factory of [api.modelCallLimitMiddleware, api.toolCallLimitMiddleware]) {
      expect(() => factory({ runLimit: limit })).toThrow(RangeError);
      expect(() => factory({ threadLimit: limit })).toThrow(RangeError);
    }
  });

  it("allows omitted limits and positive safe-integer limits", async () => {
    const api = await load();
    const { app, ran } = setup([
      api.modelCallLimitMiddleware({}), api.toolCallLimitMiddleware({ runLimit: Number.MAX_SAFE_INTEGER, exitBehavior: "end" })
    ], [turn("a"), turn("b", "other"), "Done."]);
    await expect(app.run("Use both tools.")).resolves.toMatchObject({ content: "Done." });
    expect(ran).toEqual(["lookup", "other"]);
  });

  it("uses a custom thread store across recreated middleware and apps", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { store, values, reads, writes } = recordingStore();
    const first = setup([modelCallLimitMiddleware({ threadLimit: 1, store, exitBehavior: "end" })]);
    await first.app.session({ id: "persisted" }).run("One.");
    const later = setup([modelCallLimitMiddleware({ threadLimit: 1, store, exitBehavior: "end" })]);
    await expect(later.app.session({ id: "persisted" }).run("Two.")).rejects.toMatchObject({ attempted: 2 });
    expect(later.model.calls).toBe(0);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toBe(reads[1]);
    expect(writes).toEqual([[reads[0], 1]]);
    expect([...values.values()]).toEqual([1]);
  });

  it("namespaces a shared store by model, all tools, and named tool", async () => {
    const { modelCallLimitMiddleware, toolCallLimitMiddleware } = await load();
    const { store, values } = recordingStore();
    const { app, ran } = setup([
      modelCallLimitMiddleware({ threadLimit: 3, store, exitBehavior: "end" }),
      toolCallLimitMiddleware({ threadLimit: 2, store, exitBehavior: "end" }),
      toolCallLimitMiddleware({ toolName: "lookup", threadLimit: 1, store, exitBehavior: "end" }),
      toolCallLimitMiddleware({ toolName: "other", threadLimit: 1, store, exitBehavior: "end" })
    ], [turn("a"), turn("b", "other"), "Done."]);
    await expect(app.run("Both.", { sessionId: "shared" })).resolves.toMatchObject({ content: "Done." });
    expect(ran).toEqual(["lookup", "other"]);
    expect([...values.values()].sort()).toEqual([1, 1, 2, 3]);
  });

  it("isolates thread counts across tenant and workspace identities", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app, model } = setup([modelCallLimitMiddleware({ threadLimit: 1, exitBehavior: "end" })], ["One.", "Two.", "Three."]);
    const identity = { sessionId: "same-id", orgId: "org-one", workspaceId: "workspace-one" };
    await app.run("One.", identity);
    await expect(app.run("Blocked.", identity)).rejects.toMatchObject({ attempted: 2 });
    await app.run("Two.", { ...identity, orgId: "org-two" });
    await app.run("Three.", { ...identity, workspaceId: "workspace-two" });
    expect(model.calls).toBe(3);
  });

  it("serializes concurrent thread admissions using the same custom store", async () => {
    const { modelCallLimitMiddleware, CallLimitExceededError } = await load();
    const { store, values } = recordingStore();
    const first = setup([modelCallLimitMiddleware({ threadLimit: 1, store, exitBehavior: "error" })]);
    const second = setup([modelCallLimitMiddleware({ threadLimit: 1, store, exitBehavior: "error" })]);
    const results = await Promise.allSettled([
      first.app.run("First.", { sessionId: "shared" }), second.app.run("Second.", { sessionId: "shared" })
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : undefined).toBeInstanceOf(CallLimitExceededError);
    expect(first.model.calls + second.model.calls).toBe(1);
    expect([...values.values()]).toEqual([1]);
  });

  it("recovers its admission queue after a store write rejects", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { store: backing } = recordingStore();
    const unavailable = new Error("Store unavailable.");
    let fail = true;
    const store: CallLimitStore = {
      get: (key) => backing.get(key),
      async set(key, value) {
        if (fail) { fail = false; throw unavailable; }
        await backing.set(key, value);
      }
    };
    const { app, model } = setup([modelCallLimitMiddleware({ runLimit: 1, threadLimit: 1, store, exitBehavior: "end" })]);
    await expect(app.run("One.", { sessionId: "shared" })).rejects.toBe(unavailable);
    await expect(app.run("Again.", { sessionId: "shared" })).resolves.toMatchObject({ content: "Done." });
    expect(model.calls).toBe(1);
  });
});

describe("call-limit graceful exit", () => {
  it("model finish: the third request is not sent, the last answer stays, nothing throws", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app, model } = setup([modelCallLimitMiddleware({ runLimit: 2, exitBehavior: "finish" })], [turn("a"), { content: "Second answer.", toolCalls: [call("b")] }, "Done."]);
    const result = await app.run("Loop.");
    expect(result.stopReason).toBe("model_call_limit");
    expect(result.content).toBe("Second answer.");
    expect(model.calls).toBe(2);
  });

  it("model finish is the default", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app, model } = setup([modelCallLimitMiddleware({ runLimit: 1 })], [turn("a"), "Done."]);
    const result = await app.run("Loop.");
    expect(result.stopReason).toBe("model_call_limit");
    expect(model.calls).toBe(1);
  });

  it("model finish with a thread limit ends the second run of a session with no provider call", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app, model } = setup([modelCallLimitMiddleware({ threadLimit: 1, exitBehavior: "finish" })], ["First.", "Second."]);
    const session = app.session({ id: "thread" });
    await session.run("One.");
    const second = await session.run("Two.");
    expect(second.stopReason).toBe("model_call_limit");
    expect(model.calls).toBe(1);
  });

  it("tool continue: the over-limit call fails without running, other tools run, the run completes", async () => {
    const { toolCallLimitMiddleware } = await load();
    const { app, ran } = setup([toolCallLimitMiddleware({ toolName: "lookup", runLimit: 2 })], [
      turn("a"), turn("b"), turn("c"), turn("d", "other"), "Done."
    ]);
    const result = await app.run("Use tools.");
    expect(result.content).toBe("Done.");
    expect(ran).toEqual(["lookup", "lookup", "other"]);
    const refused = result.toolResults?.find((item) => item.id === "c");
    expect(refused).toMatchObject({ ok: false });
    expect(refused?.error).toBe("Tool call limit reached; this call was not run.");
  });

  it("error still throws the payload-free CallLimitExceededError", async () => {
    const { modelCallLimitMiddleware, CallLimitExceededError } = await load();
    const { app } = setup([modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "error" })], [turn("a"), "Done."]);
    const failure = await app.run("Loop.").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CallLimitExceededError);
    expect((failure as Error).message).toBe("Call limit reached.");
  });

  it("end still throws OmegaRunLimitExceededError", async () => {
    const { modelCallLimitMiddleware } = await load();
    const { app } = setup([modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "end" })], [turn("a"), "Done."]);
    await expect(app.run("Loop.")).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 1, attempted: 2 });
  });

  it("rejects an invalid exitBehavior", async () => {
    const { modelCallLimitMiddleware, toolCallLimitMiddleware } = await load();
    expect(() => modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "stop" as never })).toThrow(TypeError);
    expect(() => modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "continue" as never })).toThrow(TypeError);
    expect(() => toolCallLimitMiddleware({ runLimit: 1, exitBehavior: "finish" as never })).toThrow(TypeError);
  });
});

// The adapter is loaded inside each test so the RED run collects every case before the export is missing.
async function adapter(): Promise<(store: ByteStore, options?: { readonly namespace?: string }) => CallLimitStore> {
  const loaded = await load() as unknown as { callLimitStoreFromByteStore?: (store: ByteStore, options?: { readonly namespace?: string }) => CallLimitStore };
  if (loaded.callLimitStoreFromByteStore === undefined) throw new Error("callLimitStoreFromByteStore is not exported");
  return loaded.callLimitStoreFromByteStore;
}
const roots: string[] = [];
afterAll(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omega-call-limit-"));
  roots.push(root);
  return root;
}

describe("callLimitStoreFromByteStore", () => {
  it("keeps a model thread limit across a restart: a new store object over the same files still refuses", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const { modelCallLimitMiddleware } = await load();
    const rootPath = await tempRoot();
    const first = setup([modelCallLimitMiddleware({ threadLimit: 1, exitBehavior: "end", store: callLimitStoreFromByteStore(new LocalFileStore({ rootPath })) })]);
    await first.app.session({ id: "durable" }).run("One.");
    // A restart: new byte store, new adapter, new middleware, new app, same directory.
    const restarted = setup([modelCallLimitMiddleware({ threadLimit: 1, exitBehavior: "end", store: callLimitStoreFromByteStore(new LocalFileStore({ rootPath })) })]);
    await expect(restarted.app.session({ id: "durable" }).run("Two.")).rejects.toMatchObject({ limit: 1, attempted: 2 });
    expect(restarted.model.calls).toBe(0);
  });

  it("holds a per-thread tool cap such as at most 2 lookups, one after another through a byte store they share", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const { toolCallLimitMiddleware } = await load();
    const bytes = new InMemoryByteStore();
    const replica = () => setup([toolCallLimitMiddleware({ toolName: "lookup", threadLimit: 2, store: callLimitStoreFromByteStore(bytes) })], [turn("a"), "Done."]);
    const one = replica();
    await one.app.session({ id: "shared" }).run("Search.");
    const two = replica();
    await two.app.session({ id: "shared" }).run("Search.");
    const three = replica();
    await three.app.session({ id: "shared" }).run("Search.");
    expect(one.ran.length + two.ran.length + three.ran.length).toBe(2);
    const other = replica();
    await other.app.session({ id: "another" }).run("Search.");
    expect(other.ran).toEqual(["lookup"]);
  });

  it("stores the count as plain decimal text under a namespaced key that fits the byte store's key limit", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const bytes = new InMemoryByteStore();
    const store = callLimitStoreFromByteStore(bytes, { namespace: "limits" });
    const long = JSON.stringify(["call-limit", "model", null, "o".repeat(300), null, "s".repeat(400)]);
    await store.set(long, 12);
    await expect(store.get(long)).resolves.toBe(12);
    await expect(store.get(`${long}x`)).resolves.toBeUndefined();
    const keys: string[] = [];
    for await (const key of bytes.yieldKeys()) keys.push(key);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.startsWith("limits:")).toBe(true);
    expect(keys[0]!.length).toBeLessThanOrEqual(512);
    expect(keys[0]).not.toContain("oooo");
    const [value] = await bytes.mget(keys);
    expect(new TextDecoder().decode(value)).toBe("12");
  });

  it("separates namespaces and defaults to call-limits", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const bytes = new InMemoryByteStore();
    await callLimitStoreFromByteStore(bytes, { namespace: "a" }).set("k", 1);
    await expect(callLimitStoreFromByteStore(bytes, { namespace: "b" }).get("k")).resolves.toBeUndefined();
    await expect(callLimitStoreFromByteStore(bytes).get("k")).resolves.toBeUndefined();
    await callLimitStoreFromByteStore(bytes).set("k", 5);
    const keys: string[] = [];
    for await (const key of bytes.yieldKeys("call-limits:")) keys.push(key);
    expect(keys).toHaveLength(1);
  });

  it("returns one adapter per byte store and namespace, so middlewares over it share one admission queue", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const bytes = new InMemoryByteStore();
    expect(callLimitStoreFromByteStore(bytes)).toBe(callLimitStoreFromByteStore(bytes));
    expect(callLimitStoreFromByteStore(bytes, { namespace: "x" })).not.toBe(callLimitStoreFromByteStore(bytes));
    expect(callLimitStoreFromByteStore(bytes)).not.toBe(callLimitStoreFromByteStore(new InMemoryByteStore()));
  });

  it("serializes concurrent thread admissions through it, so a limit of 3 admits exactly 3 of 8", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const { modelCallLimitMiddleware } = await load();
    const store = callLimitStoreFromByteStore(new InMemoryByteStore());
    const limited = modelCallLimitMiddleware({ threadLimit: 3, exitBehavior: "error", store });
    const context = { runId: "r", turn: 1, state: {}, sessionId: "s" } as unknown as Parameters<NonNullable<RuntimeMiddleware["beforeModel"]>>[1];
    const request = {} as Parameters<NonNullable<RuntimeMiddleware["beforeModel"]>>[0];
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_unused, index) =>
      limited.beforeModel!(request, { ...context, runId: `r${index}`, state: {} } as typeof context)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    await expect(store.get(JSON.stringify(["call-limit", "model", null, null, null, "s"]))).resolves.toBe(3);
  });

  it("refuses a stored value that is not a count with a payload-free KeyValueStoreError", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const bytes = new InMemoryByteStore();
    const store = callLimitStoreFromByteStore(bytes);
    await store.set("k", 1);
    const [key] = await (async () => { const out: string[] = []; for await (const k of bytes.yieldKeys()) out.push(k); return out; })();
    for (const bad of ["abc", "-1", "1.5", "", "9007199254740993", "01"]) {
      await bytes.mset([[key!, new TextEncoder().encode(bad)]]);
      const error = await store.get("k").then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(KeyValueStoreError);
      expect(error).toMatchObject({ code: "corrupt_value", operation: "mget" });
      expect(String((error as Error).message)).not.toContain(bad === "" ? "\u0000" : bad);
    }
  });

  it("refuses a count that is not a nonnegative safe integer on write, and a bad namespace at construction", async () => {
    const callLimitStoreFromByteStore = await adapter();
    const store = callLimitStoreFromByteStore(new InMemoryByteStore());
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      await expect(store.set("k", bad)).rejects.toMatchObject({ code: "invalid_input", operation: "mset" });
    }
    expect(() => callLimitStoreFromByteStore(new InMemoryByteStore(), { namespace: "" })).toThrow(KeyValueStoreError);
    expect(() => callLimitStoreFromByteStore({} as unknown as ByteStore)).toThrow(TypeError);
  });
});

describe("atomic reserve on a call-limit store", () => {
  it("admits at most threadLimit calls when two replicas share a store that reserves atomically", async () => {
    const { modelCallLimitMiddleware } = await load();
    const counts = new Map<string, number>();
    // Two store objects over one backing map: no in-process queue joins them, as with two processes.
    const replica = (): CallLimitStore & { reserved: number } => ({
      reserved: 0,
      async get(key) { await new Promise((resolve) => setTimeout(resolve, 5)); return counts.get(key); },
      async set(key, value) { await new Promise((resolve) => setTimeout(resolve, 5)); counts.set(key, value); },
      async reserve(key: string, limit: number) {
        const count = counts.get(key) ?? 0;
        if (count >= limit) return { admitted: false, count };
        counts.set(key, count + 1);
        this.reserved += 1;
        return { admitted: true, count: count + 1 };
      }
    } as CallLimitStore & { reserved: number });
    const a = replica();
    const b = replica();
    const one = setup([modelCallLimitMiddleware({ threadLimit: 1, store: a })], ["From A."]);
    const two = setup([modelCallLimitMiddleware({ threadLimit: 1, store: b })], ["From B."]);
    const results = await Promise.all([
      one.app.session({ id: "shared" }).run("a"),
      two.app.session({ id: "shared" }).run("b")
    ]);
    expect(one.model.calls + two.model.calls).toBe(1);
    expect(results.filter((result) => result.stopReason === "model_call_limit")).toHaveLength(1);
  });

  it("throws the limit error with the reserved count as attempted, and refuses a malformed reserve answer", async () => {
    const { modelCallLimitMiddleware } = await load();
    const full: CallLimitStore = { async get() { return undefined; }, async set() {}, async reserve() { return { admitted: false, count: 3 }; } } as CallLimitStore;
    const refused = setup([modelCallLimitMiddleware({ threadLimit: 3, exitBehavior: "end", store: full })]);
    await expect(refused.app.run("x")).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 3, attempted: 4 });
    for (const answer of [undefined, null, { admitted: "yes", count: 1 }, { admitted: true, count: -1 }, { admitted: true, count: 1.5 }]) {
      const bad = { async get() { return undefined; }, async set() {}, async reserve() { return answer; } } as unknown as CallLimitStore;
      const { app, model } = setup([modelCallLimitMiddleware({ threadLimit: 3, store: bad })]);
      await expect(app.run("x"), JSON.stringify(answer)).rejects.toThrow(RangeError);
      expect(model.calls).toBe(0);
    }
  });
});

describe("call-limit store edge cases", () => {
  it("does not reserve a thread slot for a call the run limit refuses, and ends gracefully on a refused reserve", async () => {
    const { modelCallLimitMiddleware } = await load();
    const counts = new Map<string, number>();
    const calls: string[] = [];
    const store = {
      async get() { calls.push("get"); return undefined; }, async set() { calls.push("set"); },
      async reserve(key: string, limit: number) { calls.push("reserve"); const count = counts.get(key) ?? 0; if (count >= limit) return { admitted: false, count }; counts.set(key, count + 1); return { admitted: true, count: count + 1 }; }
    } as CallLimitStore;
    const { app, model } = setup([modelCallLimitMiddleware({ runLimit: 1, threadLimit: 5, store })], [turn("a"), "Done."]);
    const result = await app.session({ id: "run-first" }).run("x");
    expect(result.stopReason).toBe("model_call_limit");
    expect(model.calls).toBe(1);
    expect(calls.filter((call) => call === "reserve")).toHaveLength(1);
    expect(calls).not.toContain("set");
    expect([...counts.values()]).toEqual([1]);
    const full = setup([modelCallLimitMiddleware({ threadLimit: 1, store })], ["Never sent."]);
    expect((await full.app.session({ id: "run-first" }).run("y")).stopReason).toBe("model_call_limit");
    expect(full.model.calls).toBe(0);
  });

  it("fails closed when a stored count is corrupt: the call is not admitted", async () => {
    const { modelCallLimitMiddleware, callLimitStoreFromByteStore } = await load();
    const backing = new InMemoryByteStore();
    const { app, model } = setup([modelCallLimitMiddleware({ threadLimit: 5, store: callLimitStoreFromByteStore(backing) })], ["Ok.", "Again."]);
    await app.session({ id: "corrupt" }).run("x");
    const keys: string[] = [];
    for await (const key of backing.yieldKeys()) keys.push(key);
    await backing.mset([[keys[0]!, new Uint8Array([0xff, 0xfe])]]);
    await expect(app.session({ id: "corrupt" }).run("y")).rejects.toBeInstanceOf(KeyValueStoreError);
    expect(model.calls).toBe(1);
  });

  it("validates the namespace: length 200 passes, 201, NUL, a lone surrogate and a non-string fail, a surrogate pair passes", async () => {
    const { callLimitStoreFromByteStore } = await load();
    const backing = new InMemoryByteStore();
    expect(() => callLimitStoreFromByteStore(backing, { namespace: "n".repeat(200) })).not.toThrow();
    expect(() => callLimitStoreFromByteStore(backing, { namespace: "😀" })).not.toThrow();
    for (const namespace of ["n".repeat(201), "a\0b", "\ud800", "x\udc00", 5 as never]) {
      expect(() => callLimitStoreFromByteStore(backing, { namespace })).toThrow(KeyValueStoreError);
    }
  });
});
