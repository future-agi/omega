import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryByteStore,
  InMemoryWorkflowNodeCache,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createOmega,
  defineTool,
  defineWorkflow,
  echoModel,
  inputStep,
  mapStep,
  outputStep,
  sqliteWorkflowNodeCache,
  subworkflowStep,
  toolStep,
  workflowNodeCacheFromByteStore,
  type ByteStore,
  type JsonObject,
  type JsonValue,
  type WorkflowNodeCache
} from "./index.js";

// The scope a workflow runner passes with each node cache read and write: the built-in in-memory cache holds entries
// apart by it, a byte-store cache binds the whole scope into the entry key, and the scope carries the run's sessionId.

const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (databases.length > 0) databases.pop()!.close();
});
function sqliteDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return db;
}

function counted() {
  let executions = 0;
  const execute = vi.fn((input: JsonObject): JsonValue => ({ input, sequence: ++executions }));
  const tool = defineTool({ name: "count", description: "Count node executions.", inputSchema: { type: "object", additionalProperties: true }, execute });
  const definition = defineWorkflow({
    id: "shared-workflow-id", name: "Shared workflow id",
    steps: [inputStep(), toolStep("work", tool, { cache: {} }), outputStep("output")]
  });
  return { execute, tools: new ToolRegistry().register(tool), definition, workflow: definition.workflow };
}

function runner(tools: ToolRegistry, nodeCache: WorkflowNodeCache): AgentWorkflowRunner {
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools }),
    nodeCache
  });
}

/** A byte store whose keys lose the run-id segment of the namespace, so every set of run ids lands on one namespace. */
function oneNamespaceStore(): ByteStore {
  const inner = new InMemoryByteStore();
  const collapse = (key: string): string => key.replace(/^(node-cache\.[0-9a-f]{16})\/[0-9a-f]{16}:/, "$1/same:");
  return {
    mget: (keys) => inner.mget(keys.map(collapse)),
    mset: (pairs) => inner.mset(pairs.map(([key, value]) => [collapse(key), value] as [string, Uint8Array])),
    mdelete: (keys) => inner.mdelete(keys.map(collapse)),
    yieldKeys: (prefix) => inner.yieldKeys(prefix)
  };
}

describe("an explicit in-memory node cache and the run's ids", () => {
  it("a run with another organization id does not read the first run's cached value of the same workflow id", async () => {
    const cache = new InMemoryWorkflowNodeCache();
    const { workflow, tools, execute } = counted();
    const a = await runner(tools, cache).run(workflow, { input: { a: 1 }, orgId: "org-a" });
    const b = await runner(tools, cache).run(workflow, { input: { a: 1 }, orgId: "org-b" });
    expect(a.status).toBe("succeeded");
    expect(b.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(b.output)).not.toBe(JSON.stringify(a.output));
  });

  it("app.runWorkflow with an in-memory cache on the app does not serve one organization's value to another", async () => {
    const { definition, execute } = counted();
    const app = createOmega({ providers: [echoModel()], workflowNodeCache: new InMemoryWorkflowNodeCache() });
    const first = await app.runWorkflow(definition, { a: 1 }, { orgId: "org-a" });
    const other = await app.runWorkflow(definition, { a: 1 }, { orgId: "org-b" });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(other.output)).not.toBe(JSON.stringify(first.output));
  });

  it("app.runWorkflow with an in-memory cache on the run does not serve one organization's value to another", async () => {
    const { definition, execute } = counted();
    const app = createOmega({ providers: [echoModel()] });
    const nodeCache = new InMemoryWorkflowNodeCache();
    await app.runWorkflow(definition, { a: 1 }, { orgId: "org-a", nodeCache });
    await app.runWorkflow(definition, { a: 1 }, { orgId: "org-b", nodeCache });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("runs with the same ids, and runs with no ids, still share the in-memory cache", async () => {
    const cache = new InMemoryWorkflowNodeCache();
    const { workflow, tools, execute } = counted();
    await runner(tools, cache).run(workflow, { input: { a: 1 }, orgId: "org-a", userId: "user-1", sessionId: "s-1" });
    await runner(tools, cache).run(workflow, { input: { a: 1 }, orgId: "org-a", userId: "user-1", sessionId: "s-1" });
    expect(execute).toHaveBeenCalledTimes(1);
    await runner(tools, cache).run(workflow, { input: { a: 1 } });
    await runner(tools, cache).run(workflow, { input: { a: 1 } });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe("a byte-store node cache binds the whole scope into the entry key", () => {
  it("two runs with different ids whose default namespaces are the same do not share an entry", async () => {
    const store = oneNamespaceStore();
    const { workflow, tools, execute } = counted();
    const a = await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, orgId: "org-a" });
    const b = await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, orgId: "org-b" });
    expect(a.status).toBe("succeeded");
    expect(b.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(b.output)).not.toBe(JSON.stringify(a.output));
  });

  it("runs with the same ids still share the entry when the namespaces are the same", async () => {
    const store = oneNamespaceStore();
    const { workflow, tools, execute } = counted();
    await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, orgId: "org-a" });
    await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, orgId: "org-a" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("the entry key of a run with ids differs from the entry key of the same key with other ids", async () => {
    const store = new InMemoryByteStore();
    const cache = workflowNodeCacheFromByteStore(store);
    const key = JSON.stringify(["shared-workflow-id", "work", "input"]);
    await cache.set(key, 1, undefined, { orgId: "org-a" });
    await cache.set(key, 2, undefined, { orgId: "org-b" });
    const digests: string[] = [];
    for await (const stored of store.yieldKeys()) digests.push(stored.slice(stored.indexOf(":") + 1));
    expect(digests).toHaveLength(2);
    expect(new Set(digests).size).toBe(2);
  });
});

describe("the node cache scope carries the run's explicit sessionId", () => {
  it("a run with another sessionId does not read the first run's cached value (SQLite)", async () => {
    const database = sqliteDb();
    const { workflow, tools, execute } = counted();
    const ids = { orgId: "org-a", userId: "user-1", workspaceId: "ws-1" };
    const a = await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...ids, sessionId: "session-1" });
    const b = await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...ids, sessionId: "session-2" });
    expect(a.status).toBe("succeeded");
    expect(b.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(b.output)).not.toBe(JSON.stringify(a.output));
  });

  it("a run with a sessionId and no other ids does not read a run's cached value without one (byte store)", async () => {
    const store = new InMemoryByteStore();
    const { workflow, tools, execute } = counted();
    await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 } });
    await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, sessionId: "session-1" });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("app.runWorkflow with a SQLite cache on the app holds entries apart per sessionId", async () => {
    const database = sqliteDb();
    const { definition, execute } = counted();
    const app = createOmega({ providers: [echoModel()], workflowNodeCache: sqliteWorkflowNodeCache(database) });
    await app.runWorkflow(definition, { a: 1 }, { orgId: "org-a", sessionId: "session-1" });
    await app.runWorkflow(definition, { a: 1 }, { orgId: "org-a", sessionId: "session-2" });
    expect(execute).toHaveBeenCalledTimes(2);
    await app.runWorkflow(definition, { a: 1 }, { orgId: "org-a", sessionId: "session-1" });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("the runner passes the run's sessionId in the scope of a read and a write", async () => {
    const { workflow, tools } = counted();
    const scopes: unknown[] = [];
    const cache: WorkflowNodeCache = {
      get: async (_key, scope) => { scopes.push(scope); return undefined; },
      set: async (_key, _value, _ttl, scope) => { scopes.push(scope); }
    };
    await runner(tools, cache).run(workflow, { input: { a: 1 }, orgId: "org-a", sessionId: "session-1" });
    expect(scopes).toEqual([{ orgId: "org-a", sessionId: "session-1" }, { orgId: "org-a", sessionId: "session-1" }]);
  });
});

describe("the child runs of a workflow or map step use the scope of the run that started them", () => {
  function nested(kind: "workflow" | "map", persistence?: "per-thread") {
    const { definition: child, execute } = counted();
    const options = persistence === undefined ? {} : { persistence };
    const parent = defineWorkflow({
      id: "parent-workflow", name: "Parent",
      steps: [inputStep(), kind === "map" ? mapStep("each", child, { ...options, maxConcurrency: 1 }) : subworkflowStep("sub", child, options), outputStep("output")]
    });
    return { parent, execute };
  }
  function recording() {
    const scopes: unknown[] = [];
    const cache: WorkflowNodeCache = {
      get: async (key, scope) => { if (JSON.parse(key)[1] === "work") scopes.push(scope); return undefined; },
      set: async (key, _value, _ttl, scope) => { if (JSON.parse(key)[1] === "work") scopes.push(scope); }
    };
    return { scopes, cache };
  }

  for (const persistence of [undefined, "per-thread"] as const) {
    it(`a subworkflow step's child (${persistence ?? "default persistence"}) reads and writes with the root run's ids and sessionId`, async () => {
      const { parent } = nested("workflow", persistence);
      const { scopes, cache } = recording();
      const run = await createOmega({ providers: [echoModel()] }).runWorkflow(parent, { a: 1 }, { orgId: "org-a", sessionId: "s-1", nodeCache: cache });
      expect(run.status).toBe("succeeded");
      expect(scopes).toEqual([{ orgId: "org-a", sessionId: "s-1" }, { orgId: "org-a", sessionId: "s-1" }]);
    });
  }

  it("the items of a per-thread map step with the same input share the in-memory cache within the root run's scope", async () => {
    const { parent, execute } = nested("map", "per-thread");
    const nodeCache = new InMemoryWorkflowNodeCache();
    const app = createOmega({ providers: [echoModel()] });
    const run = await app.runWorkflow(parent, [{ a: 1 }, { a: 1 }], { sessionId: "s-1", nodeCache });
    expect(run.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(1);
    await app.runWorkflow(parent, [{ a: 1 }], { sessionId: "s-2", nodeCache });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
