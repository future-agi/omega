import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryByteStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createOmega,
  defineTool,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  sqliteWorkflowNodeCache,
  toolStep,
  workflowNodeCacheFromByteStore,
  type JsonObject,
  type JsonValue,
  type WorkflowNodeCache
} from "./index.js";

// A persistent node cache shared by runs of the same workflow id: a run that names an organization, user or workspace
// reads only entries written by runs with the same ids, and a run without ids keeps the per-workflow default namespace.

type Identity = { readonly orgId?: string; readonly userId?: string; readonly workspaceId?: string };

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

describe("node cache entries of runs with different tenant ids", () => {
  const pairs: Array<[string, Identity, Identity]> = [
    ["different organization ids", { orgId: "org-a" }, { orgId: "org-b" }],
    ["different user ids", { orgId: "org-a", userId: "user-1" }, { orgId: "org-a", userId: "user-2" }],
    ["different workspace ids", { orgId: "org-a", workspaceId: "ws-1" }, { orgId: "org-a", workspaceId: "ws-2" }],
    ["different user ids, with no organization id", { userId: "user-1" }, { userId: "user-2" }],
    ["one value as an organization id, then as a user id", { orgId: "acme" }, { userId: "acme" }],
    ["one value as a user id, then as a workspace id", { userId: "acme" }, { workspaceId: "acme" }],
    ["ids that join to the same text", { orgId: "a", userId: "bc" }, { orgId: "ab", userId: "c" }],
    ["no ids, then an organization id", {}, { orgId: "org-a" }],
    ["an organization id, then no ids", { orgId: "org-a" }, {}]
  ];

  for (const [label, first, second] of pairs) {
    it(`${label}: the second run does not read the first run's cached value of the same workflow id (SQLite)`, async () => {
      const database = sqliteDb();
      const { workflow, tools, execute } = counted();
      const a = await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...first });
      const b = await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...second });
      expect(a.status).toBe("succeeded");
      expect(b.status).toBe("succeeded");
      expect(execute).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(b.output)).not.toBe(JSON.stringify(a.output));
    });
  }

  it("a run with another organization id does not read the cached value through a byte store either", async () => {
    const store = new InMemoryByteStore();
    const { workflow, tools, execute } = counted();
    const a = await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, orgId: "org-a" });
    const b = await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, orgId: "org-b" });
    expect(a.status).toBe("succeeded");
    expect(b.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(b.output)).not.toBe(JSON.stringify(a.output));
  });

  it("app.runWorkflow with a SQLite cache on the app does not serve one organization's value to another", async () => {
    const database = sqliteDb();
    const { definition, execute } = counted();
    const app = createOmega({ providers: [echoModel()], workflowNodeCache: sqliteWorkflowNodeCache(database) });
    const first = await app.runWorkflow(definition, { a: 1 }, { orgId: "org-a", userId: "user-1" });
    const other = await app.runWorkflow(definition, { a: 1 }, { orgId: "org-b", userId: "user-1" });
    expect(first.status).toBe("succeeded");
    expect(other.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(other.output)).not.toBe(JSON.stringify(first.output));
  });

  it("runs with the same tenant ids still share the cached value", async () => {
    const database = sqliteDb();
    const { workflow, tools, execute } = counted();
    const identity = { orgId: "org-a", userId: "user-1", workspaceId: "ws-1" };
    const first = await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...identity });
    const again = await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...identity });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(again.output)).toBe(JSON.stringify(first.output));
  });

  for (const [label, identity] of [
    ["organization id", { orgId: "org-a" }],
    ["user id", { userId: "user-1" }],
    ["workspace id", { workspaceId: "ws-1" }]
  ] as Array<[string, Identity]>) {
    it(`runs with the same ${label} alone still share the cached value, through a byte store too`, async () => {
      const database = sqliteDb();
      const store = new InMemoryByteStore();
      const { workflow, tools, execute } = counted();
      await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...identity });
      await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 }, ...identity });
      expect(execute).toHaveBeenCalledTimes(1);
      await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, ...identity });
      await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 }, ...identity });
      expect(execute).toHaveBeenCalledTimes(2);
    });
  }

  it("app.runWorkflow runs with the same ids still share the app's SQLite cache", async () => {
    const database = sqliteDb();
    const { definition, execute } = counted();
    const app = createOmega({ providers: [echoModel()], workflowNodeCache: sqliteWorkflowNodeCache(database) });
    const identity = { orgId: "org-a", userId: "user-1", workspaceId: "ws-1" };
    const first = await app.runWorkflow(definition, { a: 1 }, identity);
    const again = await app.runWorkflow(definition, { a: 1 }, identity);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(again.output)).toBe(JSON.stringify(first.output));
  });

  it("runs without tenant ids still share the cached value", async () => {
    const database = sqliteDb();
    const { workflow, tools, execute } = counted();
    await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 } });
    await runner(tools, sqliteWorkflowNodeCache(database)).run(workflow, { input: { a: 1 } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("a run without tenant ids keeps the per-workflow default namespace of the store key", async () => {
    const store = new InMemoryByteStore();
    const { workflow, tools } = counted();
    await runner(tools, workflowNodeCacheFromByteStore(store)).run(workflow, { input: { a: 1 } });
    const keys: string[] = [];
    for await (const key of store.yieldKeys()) keys.push(key);
    const workflowDigest = createHash("sha256").update(workflow.id, "utf8").digest("hex").slice(0, 16);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^node-cache\\.${workflowDigest}:[0-9a-f]{64}$`));
  });

  it("an explicit namespace is used as given, so runs with different tenant ids share it", async () => {
    const store = new InMemoryByteStore();
    const { workflow, tools, execute } = counted();
    await runner(tools, workflowNodeCacheFromByteStore(store, { namespace: "shared" })).run(workflow, { input: { a: 1 }, orgId: "org-a" });
    await runner(tools, workflowNodeCacheFromByteStore(store, { namespace: "shared" })).run(workflow, { input: { a: 1 }, orgId: "org-b" });
    expect(execute).toHaveBeenCalledTimes(1);
    const keys: string[] = [];
    for await (const key of store.yieldKeys()) keys.push(key);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.startsWith("shared:")).toBe(true);
  });
});
