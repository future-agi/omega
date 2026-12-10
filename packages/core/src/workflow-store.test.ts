import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

// Local structural types keep the tests collectible on the tests-only commit.
type Namespace = readonly string[];
type Item = { namespace: string[]; key: string; value: core.JsonObject; createdAt: string; updatedAt: string };
type Search = { filter?: core.JsonObject; limit?: number; offset?: number };
type Listing = { prefix?: Namespace; suffix?: Namespace; maxDepth?: number; limit?: number; offset?: number };
interface Store {
  put(namespace: Namespace, key: string, value: core.JsonObject): Promise<void>;
  get(namespace: Namespace, key: string): Promise<Item | undefined>;
  delete(namespace: Namespace, key: string): Promise<void>;
  search(prefix: Namespace, options?: Search): Promise<Item[]>;
  listNamespaces(options?: Listing): Promise<string[][]>;
}
type Context = { threadId: string; signal?: AbortSignal; store?: Store };
type Invoke = { threadId: string; signal?: AbortSignal; orgId?: string; workspaceId?: string };
const { InMemoryWorkflowStore, getWorkflowContext } = core as typeof core & {
  InMemoryWorkflowStore: new () => Store;
  getWorkflowContext(): Context | undefined;
};
const entrypoint = core.entrypoint as unknown as <Input, Result>(
  options: { name: string; store?: Store; journal?: core.OmegaDurableTaskJournalStore },
  fn: (input: Input, context: Context) => Result | Promise<Result>
) => { invoke(input: Input, options: Invoke): Promise<Result> };
const tenant = { orgId: "org-a", workspaceId: "workspace-a" };
const serializationPrototypes = [["Array.prototype", Array.prototype], ["Object.prototype", Object.prototype]] as const;

function forwardingStore(store: Store): Store {
  return {
    put: store.put.bind(store), get: store.get.bind(store), delete: store.delete.bind(store),
    search: store.search.bind(store), listNamespaces: store.listNamespaces.bind(store)
  };
}

async function storeView(store: Store, mode: "raw" | "bound" = "bound"): Promise<Store> {
  if (mode === "raw") return store;
  const capture = entrypoint({ name: "namespace-regression", store }, (_: null, context) => context.store!);
  return capture.invoke(null, { threadId: "one", ...tenant });
}

// Restore before assertions (including when the operation throws) so test reporting never sees the hook.
async function withInheritedToJSON<T>(prototype: object, operation: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(prototype, "toJSON");
  try {
    Object.defineProperty(prototype, "toJSON", { configurable: true, value: () => "same" });
    return await operation();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(prototype, "toJSON");
    else Object.defineProperty(prototype, "toJSON", previous);
  }
}

async function agentRun(store: Store | undefined, execute: (context: core.ToolExecutionContext & { store?: Store }) => Promise<core.JsonValue>, scope: Partial<Invoke> = tenant) {
  const model = scriptedModel({ turns: [{ toolCalls: [{ id: "call", name: "notes", arguments: {} }] }, "done"] });
  const options: core.OmegaRuntimeOptions & { store?: Store } = {
    providers: new core.ProviderRegistry().register(model),
    tools: new core.ToolRegistry().register(core.defineTool({
      name: "notes", description: "Read and write notes", inputSchema: {},
      execute: async (_input, context) => execute(context)
    })),
    autoTracing: false,
    ...(store === undefined ? {} : { store })
  };
  const runtime = new core.OmegaRuntime(options);
  return runtime.run({ id: "writer", name: "Writer", instructions: "Use notes", model: model.id, tools: ["notes"] }, {
    input: "go", sessionId: "agent-session", ...scope
  });
}

describe("workflow JSON store", () => {
  it("upserts by namespace and key, preserves createdAt and advances updatedAt", async () => {
    const store = new InMemoryWorkflowStore();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:00:00.000Z"));
    try {
      await expect(store.get(["notes"], "one")).resolves.toBeUndefined();
      await store.put(["notes"], "one", { revision: 1 });
      const first = (await store.get(["notes"], "one"))!;
      await store.put(["notes"], "one", { revision: 2 });
      const second = (await store.get(["notes"], "one"))!;
      expect(second).toMatchObject({ namespace: ["notes"], key: "one", value: { revision: 2 }, createdAt: first.createdAt });
      expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
      expect(await store.search([])).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it("deletes only the requested item and tolerates a missing key", async () => {
    const store = new InMemoryWorkflowStore();
    await store.put(["a"], "same", { owner: "a" });
    await store.put(["b"], "same", { owner: "b" });
    await store.delete(["a"], "same");
    await store.delete(["a"], "same");
    expect(await store.get(["a"], "same")).toBeUndefined();
    expect((await store.get(["b"], "same"))?.value).toEqual({ owner: "b" });
    expect(await store.listNamespaces()).toEqual([["b"]]);
  });

  it("searches namespace tuple prefixes and exact top-level fields newest-updated first", async () => {
    const store = new InMemoryWorkflowStore();
    await store.put(["user", "one"], "old", { kind: "note", count: 1, nested: { a: 1, b: 2 } });
    await store.put(["user", "two"], "middle", { kind: "note", count: 1, nested: { b: 2, a: 1 } });
    await store.put(["user", "two"], "wrong-type", { kind: "note", count: "1" });
    await store.put(["users"], "outside", { kind: "note", count: 1 });
    await store.put(["user"], "new", { kind: "note", count: 1, nested: { a: 1, b: 2 } });
    await store.put(["user", "one"], "old", { kind: "note", count: 1, nested: { a: 1, b: 2 } });
    const filter = { kind: "note", count: 1, nested: { a: 1, b: 2 } };
    expect((await store.search(["user"], { filter })).map((item) => item.key)).toEqual(["old", "new", "middle"]);
    expect((await store.search(["user"], { filter, limit: 1, offset: 1 })).map((item) => item.key)).toEqual(["new"]);
    expect(await store.search(["us"])).toEqual([]);
    expect(await store.search([], { limit: 0 })).toEqual([]);
    expect(await store.search([], { offset: 100 })).toEqual([]);
  });

  it("lists distinct namespaces with prefix, suffix, depth and pagination", async () => {
    const store = new InMemoryWorkflowStore();
    for (const namespace of [["a", "one", "notes"], ["a", "two", "notes"], ["a", "one", "facts"], ["b", "notes"]]) {
      await store.put(namespace, "first", {});
      await store.put(namespace, "second", {});
    }
    expect(await store.listNamespaces({ prefix: ["a"], suffix: ["notes"] }))
      .toEqual([["a", "one", "notes"], ["a", "two", "notes"]]);
    expect(await store.listNamespaces({ prefix: ["a"], suffix: ["notes"], maxDepth: 1 })).toEqual([["a"]]);
    expect(await store.listNamespaces({ maxDepth: 2, limit: 1, offset: 1 })).toEqual([["a", "two"]]);
    expect(await store.listNamespaces({ maxDepth: 0 })).toEqual([[]]);
    expect(await store.listNamespaces({ suffix: ["tes"] })).toEqual([]);
    expect(await store.listNamespaces({ limit: 0 })).toEqual([]);
  });

  it("deep-copies input values, namespaces, get results, search results and listings", async () => {
    const store = new InMemoryWorkflowStore();
    const namespace = ["notes"];
    const value = { nested: { count: 1 }, list: ["one"] };
    await store.put(namespace, "one", value);
    namespace[0] = "changed";
    value.nested.count = 9;
    value.list.push("two");
    const first = (await store.get(["notes"], "one"))!;
    (first.value.nested as core.JsonObject).count = 8;
    first.namespace[0] = "changed";
    const found = await store.search([]);
    (found[0]!.value.list as core.JsonValue[]).push("three");
    const namespaces = await store.listNamespaces();
    namespaces[0]![0] = "changed";
    expect((await store.get(["notes"], "one"))?.value).toEqual({ nested: { count: 1 }, list: ["one"] });
    expect(await store.listNamespaces()).toEqual([["notes"]]);
  });

  it("rejects non-object and non-JSON values without executing accessors", async () => {
    const store = new InMemoryWorkflowStore();
    const getter = vi.fn(() => "executed");
    const accessor = Object.defineProperty({}, "value", { enumerable: true, get: getter });
    const invalid: unknown[] = [null, [], 1, "text", true, undefined, new Date(), new Map(), { value: undefined },
      { value: NaN }, { value: Infinity }, { value: 1n }, { value: () => 1 }, { value: Symbol("v") },
      { value: new Array(1) }, { [Symbol("key")]: 1 }, accessor];
    for (const value of invalid) await expect(store.put(["n"], "k", value as core.JsonObject)).rejects.toThrow(/JSON/);
    expect(getter).not.toHaveBeenCalled();
    expect(await store.search([])).toEqual([]);
  });

  it("rejects cycles, oversize JSON and excessive nesting without replacing existing data", async () => {
    const store = new InMemoryWorkflowStore();
    await store.put(["n"], "k", { kept: true });
    const cyclic: core.JsonObject = {};
    cyclic.self = cyclic;
    let deep: core.JsonObject = {};
    for (let index = 0; index < 70; index++) deep = { child: deep };
    for (const value of [cyclic, { text: "x".repeat(65_536) }, { text: "界".repeat(30_000) }, deep]) {
      await expect(store.put(["n"], "k", value)).rejects.toThrow(/JSON|size|depth/);
    }
    expect((await store.get(["n"], "k"))?.value).toEqual({ kept: true });
  });

  it("rejects invalid namespace parts and keys on reads, writes, deletes and listing filters", async () => {
    const store = new InMemoryWorkflowStore();
    for (const part of ["", "bad\0part", "x".repeat(257), 1, null]) {
      const namespace = [part] as string[];
      await expect(store.put(namespace, "k", {})).rejects.toThrow();
      await expect(store.get(namespace, "k")).rejects.toThrow();
      await expect(store.delete(namespace, "k")).rejects.toThrow();
      await expect(store.search(namespace)).rejects.toThrow();
      await expect(store.listNamespaces({ prefix: namespace })).rejects.toThrow();
      await expect(store.listNamespaces({ suffix: namespace })).rejects.toThrow();
      await expect(store.put(["n"], part as string, {})).rejects.toThrow();
      await expect(store.get(["n"], part as string)).rejects.toThrow();
      await expect(store.delete(["n"], part as string)).rejects.toThrow();
    }
    await expect(store.put(Array.from({ length: 65 }, () => "n"), "k", {})).rejects.toThrow();
    await expect(store.search("n" as unknown as Namespace)).rejects.toThrow();
  });

  it("validates pagination and depth instead of accepting coercions or unbounded pages", async () => {
    const store = new InMemoryWorkflowStore();
    for (const invalid of [-1, 0.5, NaN, Infinity, "1"]) {
      await expect(store.search([], { limit: invalid as number })).rejects.toThrow();
      await expect(store.search([], { offset: invalid as number })).rejects.toThrow();
      await expect(store.listNamespaces({ maxDepth: invalid as number })).rejects.toThrow();
      await expect(store.listNamespaces({ limit: invalid as number })).rejects.toThrow();
      await expect(store.listNamespaces({ offset: invalid as number })).rejects.toThrow();
    }
    await expect(store.search([], { limit: 1001 })).rejects.toThrow();
    await expect(store.listNamespaces({ limit: 1001 })).rejects.toThrow();
  });

  it("treats prototype-like keys as data and filters only stored own fields", async () => {
    const store = new InMemoryWorkflowStore();
    const value = JSON.parse('{"__proto__":{"safe":true},"constructor":"literal","nested":[null,true,0]}') as core.JsonObject;
    await store.put(["__proto__"], "constructor", value);
    expect((await store.get(["__proto__"], "constructor"))?.value).toEqual(value);
    expect(await store.search([], { filter: { toString: "not stored" } })).toEqual([]);
    expect(await store.search([], { filter: JSON.parse('{"__proto__":{"safe":true}}') as core.JsonObject })).toHaveLength(1);
  });
});

describe("run-scoped workflow store injection", () => {
  it("shares memory across functional threads and exposes the same bound store inside tasks", async () => {
    const store = new InMemoryWorkflowStore();
    const remember = core.task("remember", async (value: string) => {
      const context = getWorkflowContext()!;
      expect(context.store).toBeDefined();
      const previous = await context.store!.get(["notes"], "same");
      await context.store!.put(["notes"], "same", { value });
      return previous?.value ?? null;
    });
    const run = entrypoint({ name: "memory", store }, async (value: string, context) => {
      expect(context.store).toBe(getWorkflowContext()!.store);
      return remember(value);
    });
    expect(await run.invoke("first", { threadId: "one", ...tenant })).toBeNull();
    expect(await run.invoke("second", { threadId: "two", ...tenant })).toEqual({ value: "first" });
    expect(getWorkflowContext()).toBeUndefined();
  });

  it("isolates orgs and workspaces including task replay on an identical threadId", async () => {
    const store = new InMemoryWorkflowStore();
    const activity = core.task("inspect", async (value: string) => {
      const view = getWorkflowContext()!.store!;
      const before = await view.get(["notes"], "same");
      const namespaces = await view.listNamespaces();
      const hits = await view.search([]);
      await view.put(["notes"], "same", { value });
      return { before: before?.value ?? null, namespaces, hits: hits.length };
    });
    const run = entrypoint({ name: "tenant-memory", store }, (value: string) => activity(value));
    for (const scope of [tenant, { orgId: "org-b", workspaceId: tenant.workspaceId }, { orgId: tenant.orgId, workspaceId: "workspace-b" }]) {
      expect(await run.invoke(scope.orgId + scope.workspaceId, { threadId: "same", ...scope }))
        .toEqual({ before: null, namespaces: [], hits: 0 });
    }
    const read = entrypoint({ name: "read", store }, async (_: null, context) => ({
      value: (await context.store!.get(["notes"], "same"))?.value,
      namespaces: await context.store!.listNamespaces({ prefix: [], suffix: ["notes"], maxDepth: 1 }),
      hits: await context.store!.search([])
    }));
    const result = await read.invoke(null, { threadId: "later", ...tenant });
    expect(result.value).toEqual({ value: tenant.orgId + tenant.workspaceId });
    expect(result.namespaces).toEqual([["notes"]]);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.namespace).toEqual(["notes"]);
  });

  it("keeps concurrent functional contexts and their namespace pages separate", async () => {
    const store = new InMemoryWorkflowStore();
    const run = entrypoint({ name: "concurrent", store }, async (value: string, context) => {
      await context.store!.put(["notes", "a"], "k", { value });
      await Promise.resolve();
      await context.store!.put(["notes", "b"], "k", { value });
      expect(getWorkflowContext()!.store).toBe(context.store);
      return { value: (await context.store!.get(["notes", "a"], "k"))!.value,
        namespaces: await context.store!.listNamespaces({ maxDepth: 2, limit: 1, offset: 1 }) };
    });
    expect(await Promise.all(["a", "b"].map((value) => run.invoke(value, {
      threadId: "same", orgId: value, workspaceId: "w"
    })))).toEqual([
      { value: { value: "a" }, namespaces: [["notes", "b"]] },
      { value: { value: "b" }, namespaces: [["notes", "b"]] }
    ]);
  });

  it("does not permit a bound view to escape through crafted namespaces or identity mutation", async () => {
    const store = new InMemoryWorkflowStore();
    let view: Store | undefined;
    const run = entrypoint({ name: "capture", store }, (_: null, context) => { view = context.store; return null; });
    const identity = { threadId: "one", ...tenant };
    await run.invoke(null, identity);
    identity.orgId = "org-b";
    await view!.put(["..", "org-b", "workspace-a"], "same", { owner: "a" });
    const other = entrypoint({ name: "other", store }, async () => {
      const otherView = getWorkflowContext()!.store!;
      await otherView.delete(["..", "org-b", "workspace-a"], "same");
      return otherView.search([]);
    });
    expect(await other.invoke(null, { threadId: "other", orgId: "org-b", workspaceId: "workspace-a" })).toEqual([]);
    expect((await view!.search([]))[0]?.value).toEqual({ owner: "a" });
    expect(await view!.listNamespaces({ maxDepth: 0 })).toEqual([[]]);
    expect(Object.keys(view!).sort()).toEqual(["delete", "get", "listNamespaces", "put", "search"]);
  });

  it("requires explicit valid org and workspace ids before invoking a store-enabled body", async () => {
    const store = new InMemoryWorkflowStore();
    const body = vi.fn(() => null);
    const run = entrypoint({ name: "required-tenant", store }, body);
    for (const scope of [{}, { orgId: "a" }, { workspaceId: "w" }, { orgId: "", workspaceId: "w" }, { orgId: "a", workspaceId: "bad\0id" }]) {
      await expect(run.invoke(null, { threadId: "one", ...scope })).rejects.toThrow(/orgId|workspaceId/);
    }
    expect(body).not.toHaveBeenCalled();
  });

  it("reads descriptor-backed scope once and refuses trap-only tenant identities", async () => {
    const store = new InMemoryWorkflowStore();
    const readOrg = vi.fn(() => "org-a");
    const run = entrypoint({ name: "checked", store }, async (_: null, context) => {
      await context.store!.put(["notes"], "k", { ok: true });
      return null;
    });
    await run.invoke(null, { threadId: "one", get orgId() { return readOrg(); }, workspaceId: "w" });
    expect(readOrg).toHaveBeenCalledTimes(1);
    const trap = new Proxy({ threadId: "two", workspaceId: "w" }, {
      get(target, key, receiver) { return key === "orgId" ? "org-a" : Reflect.get(target, key, receiver); }
    });
    await expect(run.invoke(null, trap)).rejects.toThrow(/orgId/);
  });

  it("agent tools read and write the same tenant store as functional tasks", async () => {
    const store = new InMemoryWorkflowStore();
    const seed = entrypoint({ name: "seed", store }, async (_: null, context) => {
      await context.store!.put(["notes"], "same", { from: "functional" });
      return null;
    });
    await seed.invoke(null, { threadId: "one", ...tenant });
    const result = await agentRun(store, async (context) => {
      const previous = await context.store!.get(["notes"], "same");
      await context.store!.put(["notes"], "same", { from: "agent" });
      return previous!.value;
    });
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { from: "functional" } });
    const read = entrypoint({ name: "read-agent", store }, async (_: null, context) => (await context.store!.get(["notes"], "same"))!.value);
    expect(await read.invoke(null, { threadId: "two", ...tenant })).toEqual({ from: "agent" });
  });

  it("agent runs cannot get, delete, search or list another org or workspace", async () => {
    const store = new InMemoryWorkflowStore();
    for (const scope of [tenant, { orgId: "org-b", workspaceId: tenant.workspaceId }, { orgId: tenant.orgId, workspaceId: "workspace-b" }]) {
      const result = await agentRun(store, async (context) => {
        const view = context.store!;
        expect(await view.get(["notes"], "same")).toBeUndefined();
        expect(await view.search([])).toEqual([]);
        expect(await view.listNamespaces()).toEqual([]);
        await view.delete(["notes"], "same");
        await view.put(["notes"], "same", { orgId: context.orgId!, workspaceId: context.workspaceId! });
        return (await view.get(["notes"], "same"))!.value;
      }, scope);
      expect(result.toolResults[0]).toMatchObject({ ok: true, content: scope });
    }
    const own = await agentRun(store, async (context) => (await context.store!.get(["notes"], "same"))!.value);
    expect(own.toolResults[0]).toMatchObject({ ok: true, content: tenant });
  });

  it("agent store binding uses the checked run identity rather than a Proxy get trap", async () => {
    const store = new InMemoryWorkflowStore();
    const model = scriptedModel({ turns: [{ toolCalls: [{ id: "c", name: "notes", arguments: {} }] }, "done"] });
    const options: core.OmegaRuntimeOptions & { store?: Store } = {
      store, autoTracing: false, providers: new core.ProviderRegistry().register(model),
      tools: new core.ToolRegistry().register(core.defineTool({ name: "notes", description: "notes", inputSchema: {},
        execute: async (_input, context: core.ToolExecutionContext & { store?: Store }) => {
          await context.store!.put(["notes"], "same", { orgId: context.orgId! });
          return null;
        } }))
    };
    const input = new Proxy({ input: "go", ...tenant }, {
      get(target, key, receiver) { return key === "orgId" ? "forged" : Reflect.get(target, key, receiver); }
    });
    const result = await new core.OmegaRuntime(options).run({ id: "a", name: "a", instructions: "notes", model: model.id, tools: ["notes"] }, input);
    expect(result.toolResults[0]?.ok).toBe(true);
    const read = entrypoint({ name: "check-agent-scope", store }, async (_: null, context) => (await context.store!.get(["notes"], "same"))!.value);
    expect(await read.invoke(null, { threadId: "one", ...tenant })).toEqual({ orgId: tenant.orgId });
  });

  it("rejects store-enabled agent runs without both tenant ids before executing tools", async () => {
    const store = new InMemoryWorkflowStore();
    const execute = vi.fn(async () => null);
    await expect(agentRun(store, execute, {})).rejects.toThrow(/orgId|workspaceId/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("omits store entirely from unconfigured functional, task and agent contexts", async () => {
    const plainTask = core.task("plain", () => {
      expect(Object.hasOwn(getWorkflowContext()!, "store")).toBe(false);
      return "plain";
    });
    const run = entrypoint({ name: "plain" }, (_: null, context) => {
      expect(Object.hasOwn(context, "store")).toBe(false);
      return plainTask();
    });
    expect(await run.invoke(null, { threadId: "plain" })).toBe("plain");
    const output = await agentRun(undefined, async (context) => ({ hasStore: Object.hasOwn(context, "store") }), {});
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { hasStore: false } });
  });
});

describe("workflow store isolation regressions", () => {
  it.each(serializationPrototypes)("keeps record keys and namespace deduplication distinct with %s.toJSON", async (_name, prototype) => {
    const store = new InMemoryWorkflowStore();
    await store.put(["a"], "same", { owner: "a" });
    await store.put(["b"], "same", { owner: "b" });
    const result = await withInheritedToJSON(prototype, async () => {
      const first = await store.get(["a"], "same");
      const second = await store.get(["b"], "same");
      const namespaces = await store.listNamespaces();
      await store.put(["a"], "other", { fresh: true });
      const inserted = await store.get(["a"], "other");
      await store.delete(["b"], "same");
      return { first, second, namespaces, inserted };
    });
    expect(result.first?.value).toEqual({ owner: "a" });
    expect(result.second?.value).toEqual({ owner: "b" });
    expect(result.namespaces).toEqual([["a"], ["b"]]);
    expect(result.inserted?.value).toEqual({ fresh: true });
    expect((await store.get(["a"], "other"))?.value).toEqual({ fresh: true });
    expect(await store.get(["b"], "same")).toBeUndefined();
    expect((await store.get(["a"], "same"))?.value).toEqual({ owner: "a" });
  });

  it.each(serializationPrototypes)("isolates bound tenant reads and namespace listings with %s.toJSON", async (_name, prototype) => {
    const store = new InMemoryWorkflowStore();
    const capture = entrypoint({ name: "hooked-views", store }, (_: null, context) => context.store!);
    const results = await withInheritedToJSON(prototype, async () => {
      const first = await capture.invoke(null, { threadId: "same", ...tenant });
      const second = await capture.invoke(null, { threadId: "same", ...tenant, orgId: "org-b" });
      await first.put(["notes"], "same", { owner: "a" });
      await first.put(["facts"], "same", { owner: "a-facts" });
      await second.put(["notes"], "same", { owner: "b" });
      await second.put(["facts"], "same", { owner: "b-facts" });
      const read = async (view: Store) => ({
        value: (await view.get(["notes"], "same"))?.value,
        hits: (await view.search([])).map((item) => item.value),
        namespaces: await view.listNamespaces()
      });
      return [await read(first), await read(second)];
    });
    expect(results).toEqual([
      { value: { owner: "a" }, hits: [{ owner: "a-facts" }, { owner: "a" }], namespaces: [["facts"], ["notes"]] },
      { value: { owner: "b" }, hits: [{ owner: "b-facts" }, { owner: "b" }], namespaces: [["facts"], ["notes"]] }
    ]);
  });

  it.each(serializationPrototypes)("isolates tenant replay and task call keys with %s.toJSON", async (_name, prototype) => {
    const journal = new core.InMemoryOmegaDurableTaskJournalStore();
    const calls: string[] = [];
    const remember = core.task("remember", (value: string) => { calls.push(value); return value; });
    const other = core.task("other", (value: string) => { calls.push(value); return value; });
    const run = entrypoint({ name: "hooked-replay", store: new InMemoryWorkflowStore(), journal }, async (value: string) => [
      await remember(value), await remember(`${value}-again`), await other(`${value}-other`)
    ]);
    const results = await withInheritedToJSON(prototype, async () => [
      await run.invoke("a", { threadId: "same", ...tenant }),
      await run.invoke("b", { threadId: "same", ...tenant, orgId: "org-b" }),
      await run.invoke("ignored", { threadId: "same", ...tenant })
    ]);
    expect(results).toEqual([["a", "a-again", "a-other"], ["b", "b-again", "b-other"], ["a", "a-again", "a-other"]]);
    expect(await run.invoke("ignored", { threadId: "same", ...tenant })).toEqual(["a", "a-again", "a-other"]);
    expect(calls).toEqual(["a", "a-again", "a-other", "b", "b-again", "b-other"]);
    expect(await journal.list()).toHaveLength(6);
  });

  it.each(["legacy-first", "scoped-first"] as const)("separates scoped replay from an identical legacy thread identity (%s)", async (order) => {
    const journal = new core.InMemoryOmegaDurableTaskJournalStore();
    const body = vi.fn((value: string) => value);
    const remember = core.task("remember", body);
    const plain = entrypoint({ name: "migration", journal }, (value: string) => remember(value));
    const scoped = entrypoint({ name: "migration", journal, store: new InMemoryWorkflowStore() }, (value: string) => remember(value));
    const threadId = "thread";
    const legacyThreadId = JSON.stringify([tenant.orgId, tenant.workspaceId, threadId]);
    const legacy = () => plain.invoke("legacy", { threadId: legacyThreadId });
    const bound = () => scoped.invoke("scoped", { threadId, ...tenant });
    const results = order === "legacy-first" ? [await legacy(), await bound()] : [await bound(), await legacy()];
    expect(results).toEqual(order === "legacy-first" ? ["legacy", "scoped"] : ["scoped", "legacy"]);
    expect(await legacy()).toBe("legacy");
    expect(await bound()).toBe("scoped");
    expect(body).toHaveBeenCalledTimes(2);
    const records = await journal.list();
    expect(records).toHaveLength(2);
    const plainRecord = records.find((record) => record.result === "legacy")!;
    const scopedRecord = records.find((record) => record.result === "scoped")!;
    const stepId = JSON.stringify(["remember", 0]);
    expect(plainRecord).toMatchObject({ taskId: "migration", epochId: legacyThreadId, stepId,
      idempotencyKey: JSON.stringify(["functional", "migration", legacyThreadId, stepId, 0]) });
    expect(Object.hasOwn(plainRecord, "metadata")).toBe(false);
    expect(scopedRecord.stepId).not.toBe(plainRecord.stepId);
    expect(scopedRecord.idempotencyKey).not.toBe(plainRecord.idempotencyKey);
    expect(scopedRecord.metadata).toEqual({ ...tenant, threadId });
  });

  it.each([
    ["missing", undefined],
    ["another org", { ...tenant, orgId: "other", threadId: "one" }],
    ["another workspace", { ...tenant, workspaceId: "other", threadId: "one" }],
    ["another thread", { ...tenant, threadId: "other" }]
  ] as const)("refuses scoped replay with %s tenancy metadata", async (_label, metadata) => {
    const journal = new core.InMemoryOmegaDurableTaskJournalStore();
    const body = vi.fn(() => "saved");
    const remember = core.task("remember", body);
    const run = entrypoint({ name: "checked-replay", journal, store: new InMemoryWorkflowStore() }, () => remember());
    await run.invoke(null, { threadId: "one", ...tenant });
    const record = { ...(await journal.list())[0]! };
    if (metadata === undefined) Reflect.deleteProperty(record, "metadata");
    else Object.defineProperty(record, "metadata", { value: metadata });
    vi.spyOn(journal, "list").mockResolvedValueOnce([record]);
    await expect(run.invoke(null, { threadId: "one", ...tenant })).rejects.toThrow(/tenan|scope/i);
    expect(body).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["put", "object"], ["put", "array"], ["search-filter", "object"], ["search-filter", "array"]
  ] as const)("snapshots each %s %s descriptor once without invoking a changed accessor", async (operation, shape) => {
    const store = new InMemoryWorkflowStore();
    const getter = vi.fn(() => "executed");
    const reads = new Map<PropertyKey, number>();
    const get = vi.fn();
    const target = shape === "object" ? { value: "kept" } : ["kept"];
    const field = shape === "object" ? "value" : "0";
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(object, key) {
        const count = (reads.get(key) ?? 0) + 1;
        reads.set(key, count);
        if (key === field && count > 1) return { configurable: true, enumerable: true, get: getter };
        return Reflect.getOwnPropertyDescriptor(object, key);
      },
      get(object, key, receiver) { get(key); return Reflect.get(object, key, receiver); }
    });
    await store.put(["notes"], "same", { nested: target });
    let items: Item[];
    if (operation === "put") {
      await store.put(["notes"], "same", { nested: proxy });
      items = [(await store.get(["notes"], "same"))!];
    } else {
      items = await store.search([], { filter: { nested: proxy } });
    }
    expect(getter).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(reads.get(field)).toBe(1);
    if (shape === "array") expect(reads.get("length")).toBe(1);
    expect(items.map((item) => item.value)).toEqual([{ nested: target }]);
  });

  it("matches bound suffixes only against visible namespace components", async () => {
    const store = new InMemoryWorkflowStore();
    const capture = entrypoint({ name: "suffix-view", store }, (_: null, context) => context.store!);
    const view = await capture.invoke(null, { threadId: "one", ...tenant });
    await view.put([], "root", {});
    await view.put(["notes"], "one", {});
    const partition = (await store.listNamespaces())[0]![0]!;
    expect(await view.listNamespaces({ suffix: [partition] })).toEqual([]);
    expect(await view.listNamespaces({ suffix: [partition, "notes"] })).toEqual([]);
    expect(await view.listNamespaces({ suffix: [partition, "notes"], maxDepth: 0 })).toEqual([]);
    // The same string is still a valid literal user component, not a forbidden namespace name.
    await view.put([partition, "notes"], "literal", {});
    expect(await view.listNamespaces({ suffix: [partition, "notes"], limit: 1 })).toEqual([[partition, "notes"]]);
    expect(await view.listNamespaces({ suffix: ["notes"], limit: 1, offset: 1 })).toEqual([[partition, "notes"]]);
  });

  it("filters bound suffixes before depth truncation, deduplication and pagination", async () => {
    const store = new InMemoryWorkflowStore();
    const capture = entrypoint({ name: "suffix-page", store }, (_: null, context) => context.store!);
    const view = await capture.invoke(null, { threadId: "one", ...tenant });
    await view.put([], "root", {});
    const partition = (await store.listNamespaces())[0]![0]!;
    for (const ns of [["a", "one", partition], ["a", "two", partition], ["b", partition]]) await view.put(ns, "k", {});
    expect(await view.listNamespaces({ suffix: [partition], maxDepth: 1, limit: 1, offset: 1 })).toEqual([["b"]]);
    expect(await view.listNamespaces({ suffix: [partition], maxDepth: 0 })).toEqual([[]]);
    expect(await view.listNamespaces({ prefix: ["a"], suffix: [partition], maxDepth: 1 })).toEqual([["a"]]);
    expect(await view.listNamespaces({ suffix: [partition], limit: 0 })).toEqual([]);
    expect(await view.listNamespaces({ suffix: [partition], maxDepth: 1, offset: 2 })).toEqual([]);
  });

  it("fills bound suffix pages after excluding hidden matches across backend page boundaries", async () => {
    const store = new InMemoryWorkflowStore();
    const capture = entrypoint({ name: "suffix-many", store }, (_: null, context) => context.store!);
    const view = await capture.invoke(null, { threadId: "one", ...tenant });
    await view.put([], "root", {});
    const partition = (await store.listNamespaces())[0]![0]!;
    for (let index = 0; index <= 1000; index++) await view.put([String(index).padStart(4, "0"), partition], "k", {});
    expect(await view.listNamespaces({ suffix: [partition], maxDepth: 1, offset: 1000, limit: 1 })).toEqual([["1000"]]);
    expect(await view.listNamespaces({ suffix: [partition], maxDepth: 1, offset: 999, limit: 2 })).toEqual([["0999"], ["1000"]]);
  });
});

describe("bounded workflow namespace listing", () => {
  it.each([
    ["forwarded", "ordinary"], ["forwarded", "partition"],
    ["in-memory", "ordinary"], ["in-memory", "partition"]
  ] as const)("bounds a one-result suffix listing over 10000 matches (%s, %s)", async (backendKind, suffixKind) => {
    const memory = new InMemoryWorkflowStore();
    const backend = backendKind === "forwarded" ? forwardingStore(memory) : memory;
    const view = await storeView(backend);
    await view.put([], "root", {});
    const partition = (await memory.listNamespaces())[0]![0]!;
    const suffix = [suffixKind === "partition" ? partition : "notes"];
    for (let index = 0; index < 10_000; index++) {
      await view.put([String(index).padStart(5, "0"), ...suffix], "k", {});
    }
    const listing = vi.spyOn(backend, "listNamespaces");
    try {
      expect(await view.listNamespaces({ suffix, maxDepth: 1, limit: 1 })).toEqual([["00000"]]);
      expect(listing.mock.calls.length).toBeLessThanOrEqual(1);
      if (suffixKind === "ordinary") {
        expect(listing).toHaveBeenCalledWith({ prefix: [partition], suffix, maxDepth: 2, limit: 1, offset: 0 });
      }
    } finally { listing.mockRestore(); }
  }, 20_000);

  it("scans in-memory records once when suffix truncation collapses several backend pages", async () => {
    const memory = new InMemoryWorkflowStore();
    const view = await storeView(memory);
    await view.put([], "root", {});
    const partition = (await memory.listNamespaces())[0]![0]!;
    for (let index = 0; index < 2000; index++) await view.put(["a", String(index), partition], "k", {});
    await view.put(["b", partition], "k", {});
    const values = vi.spyOn(Map.prototype, "values");
    let scans = 0;
    let result: string[][];
    try {
      result = await view.listNamespaces({ suffix: [partition], maxDepth: 1, offset: 1, limit: 1 });
      scans = values.mock.calls.length;
    } finally { values.mockRestore(); }
    expect(result).toEqual([["b"]]);
    // One iteration over retained records and one over the distinct, truncated namespaces.
    expect(scans).toBe(2);
  });

  it("delegates a partition-looking suffix when the visible prefix excludes a hidden match", async () => {
    const memory = new InMemoryWorkflowStore();
    const backend = forwardingStore(memory);
    const view = await storeView(backend);
    await view.put([], "root", {});
    const partition = (await memory.listNamespaces())[0]![0]!;
    await view.put(["notes", partition], "k", {});
    const listing = vi.spyOn(backend, "listNamespaces");
    try {
      expect(await view.listNamespaces({ prefix: ["notes"], suffix: [partition], limit: 1 })).toEqual([["notes", partition]]);
      expect(listing).toHaveBeenCalledTimes(1);
      expect(listing).toHaveBeenCalledWith({ prefix: [partition, "notes"], suffix: [partition], limit: 1, offset: 0 });
    } finally { listing.mockRestore(); }
  });

  it("stops after the requested distinct visible page across duplicate backend pages", async () => {
    const memory = new InMemoryWorkflowStore();
    const backend = forwardingStore(memory);
    const view = await storeView(backend);
    await view.put([], "root", {});
    const partition = (await memory.listNamespaces())[0]![0]!;
    const listing = vi.spyOn(backend, "listNamespaces").mockImplementation(async (options) => {
      const offset = options?.offset ?? 0;
      if (offset >= 2000) return [];
      return Array.from({ length: 1000 }, (_, index) => [partition, offset === 0 ? "a" : "b", String(index).padStart(4, "0"), partition]);
    });
    try {
      expect(await view.listNamespaces({ suffix: [partition], maxDepth: 1, offset: 1, limit: 1 })).toEqual([["b"]]);
      expect(listing).toHaveBeenCalledTimes(2);
    } finally { listing.mockRestore(); }
  });

  it("rejects after 16 full backend pages instead of scanning an endless suffix listing", async () => {
    const memory = new InMemoryWorkflowStore();
    const backend = forwardingStore(memory);
    const view = await storeView(backend);
    await view.put([], "root", {});
    const partition = (await memory.listNamespaces())[0]![0]!;
    let calls = 0;
    const listing = vi.spyOn(backend, "listNamespaces").mockImplementation(async (options) => {
      // Bound the RED fixture too: the old implementation must fail, not hang the test runner.
      if (++calls > 16) throw new Error("test sentinel: backend scan did not stop");
      await Promise.resolve();
      return Array.from({ length: 1000 }, (_, index) => [partition, "same", String((options?.offset ?? 0) + index).padStart(6, "0"), partition]);
    });
    try {
      await expect(view.listNamespaces({ suffix: [partition], maxDepth: 1, offset: 1, limit: 1 }))
        .rejects.toThrow(/16.*16000.*scan limit/);
      expect(calls).toBe(16);
    } finally { listing.mockRestore(); }
  });

  it("rejects an oversized backend page before processing its namespaces", async () => {
    const memory = new InMemoryWorkflowStore();
    const backend = forwardingStore(memory);
    const view = await storeView(backend);
    await view.put([], "root", {});
    const partition = (await memory.listNamespaces())[0]![0]!;
    const listing = vi.spyOn(backend, "listNamespaces")
      .mockResolvedValueOnce(Array.from({ length: 1001 }, (_, index) => [partition, String(index), partition]))
      .mockResolvedValue([]);
    try {
      await expect(view.listNamespaces({ suffix: [partition], limit: 1 })).rejects.toThrow(/page.*1000/);
      expect(listing).toHaveBeenCalledTimes(1);
    } finally { listing.mockRestore(); }
  });
});

describe("indexed workflow namespace snapshots", () => {
  const operations = ["put", "get", "delete", "search", "prefix", "suffix"] as const;
  const invoke = (store: Store, operation: typeof operations[number], ns: Namespace): Promise<unknown> => {
    if (operation === "search") return store.search(ns);
    if (operation === "prefix" || operation === "suffix") return store.listNamespaces({ [operation]: ns });
    if (operation === "put") return store.put(ns, "k", {});
    return store[operation](ns, "k");
  };

  it.each(["raw", "bound"] as const)("rejects a 65-component custom iterator on every namespace input without consuming it (%s)", async (mode) => {
    const store = await storeView(new InMemoryWorkflowStore(), mode);
    for (const operation of operations) {
      const iterator = vi.fn(function* () { for (let index = 0; index < 65; index++) yield "n"; });
      const ns = Object.defineProperty(["a", "b"], Symbol.iterator, { value: iterator });
      const error = await invoke(store, operation, ns).then(() => undefined, (failure: unknown) => failure);
      expect(iterator).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(TypeError);
    }
  });

  it.each(["raw", "bound"] as const)("rejects a nonterminating custom iterator on every namespace input without consuming it (%s)", async (mode) => {
    const store = await storeView(new InMemoryWorkflowStore(), mode);
    for (const operation of operations) {
      let steps = 0;
      const next = vi.fn(() => {
        // Every returned step is nonterminal; a sentinel prevents an unfixed RED run hanging forever.
        if (++steps > 65) throw new Error("test sentinel: namespace iterator was consumed");
        return { value: "n", done: false };
      });
      const iterator = vi.fn(() => ({ next }));
      const ns = Object.defineProperty(["a", "b"], Symbol.iterator, { value: iterator });
      const error = await invoke(store, operation, ns).then(() => undefined, (failure: unknown) => failure);
      expect(iterator).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(TypeError);
    }
  });

  it.each(["raw", "bound"] as const)("rejects inherited sparse namespace slots on every namespace input (%s)", async (mode) => {
    const store = await storeView(new InMemoryWorkflowStore(), mode);
    for (const operation of operations) {
      const ns = new Array<string>(1);
      const prototype = Object.create(Array.prototype) as object;
      Object.defineProperty(prototype, "0", { configurable: true, value: "inherited" });
      let error: unknown;
      try {
        Object.setPrototypeOf(ns, prototype);
        error = await invoke(store, operation, ns).then(() => undefined, (failure: unknown) => failure);
      } finally { Object.setPrototypeOf(ns, Array.prototype); }
      expect(error).toBeInstanceOf(TypeError);
    }
  });

  it.each(["raw", "bound"] as const)("rejects namespace index accessors on every namespace input without executing them (%s)", async (mode) => {
    const store = await storeView(new InMemoryWorkflowStore(), mode);
    for (const operation of operations) {
      const getter = vi.fn(() => "n");
      const ns = Object.defineProperty(["n"], "0", { get: getter });
      const error = await invoke(store, operation, ns).then(() => undefined, (failure: unknown) => failure);
      expect(getter).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(TypeError);
    }
  });

  it.each(["raw", "bound"] as const)("snapshots each own namespace index and length once and round-trips every listed namespace (%s)", async (mode) => {
    const store = await storeView(new InMemoryWorkflowStore(), mode);
    const reads = new Map<PropertyKey, number>();
    const get = vi.fn();
    const getter = vi.fn(() => "changed");
    const ns = new Proxy(["a", "b"], {
      getOwnPropertyDescriptor(target, key) {
        const count = (reads.get(key) ?? 0) + 1;
        reads.set(key, count);
        if (key === "0" && count > 1) return { configurable: true, enumerable: true, get: getter };
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      get(target, key, receiver) { get(key); return Reflect.get(target, key, receiver); }
    });
    await store.put(ns, "k", {});
    expect(get).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled();
    for (const key of ["length", "0", "1"]) expect(reads.get(key)).toBe(1);
    await store.put([], "k", {});
    await store.put(Array.from({ length: mode === "raw" ? 64 : 63 }, () => "deep"), "k", {});
    const listed = await store.listNamespaces();
    expect(listed).toHaveLength(3);
    for (const namespace of listed) {
      expect((await store.get(namespace, "k"))?.namespace).toEqual(namespace);
      await store.delete(namespace, "k");
      expect(await store.get(namespace, "k")).toBeUndefined();
    }
    expect(await store.listNamespaces()).toEqual([]);
  });
});
