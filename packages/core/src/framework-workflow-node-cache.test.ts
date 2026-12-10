import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  defineTool,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  toolStep,
  type JsonObject,
  type JsonValue,
  type OmegaApp,
  type OmegaWorkflowStepOptions,
  InMemoryWorkflowRunStore,
  workflowRunCheckpoint
} from "./index.js";

// `app.runWorkflow` keeps the output of a step that sets `cache`, in a cache the app holds: a second run with the same
// input (and the same identity) reuses it. `nodeCache: false` on a run, or `workflowNodeCache: false` on the app, turns it off.

type Cache = {
  get(key: string): Promise<JsonValue | undefined>;
  set(key: string, value: JsonValue, ttlMs?: number): Promise<void>;
};
const cacheOptions = (options: object): never => options as never;

function spy() {
  const entries = new Map<string, JsonValue>();
  return {
    get: vi.fn(async (key: string) => entries.get(key)),
    set: vi.fn(async (key: string, value: JsonValue, _ttlMs?: number) => { entries.set(key, JSON.parse(JSON.stringify(value)) as JsonValue); })
  } satisfies Cache;
}

function counted(options: OmegaWorkflowStepOptions = { cache: {} }, failFirst = false) {
  let executions = 0;
  const tool = defineTool({
    name: "count", description: "Count step executions.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: (input: JsonObject): JsonValue => {
      executions += 1;
      if (failFirst && executions === 1) throw new Error("first call fails");
      return { input, sequence: executions };
    }
  });
  const workflow = defineWorkflow({
    id: "cached", name: "Cached", steps: [inputStep(), toolStep("work", tool, options), outputStep("output")]
  });
  return { workflow, executions: () => executions };
}

const appWith = (options: object = {}): OmegaApp => createOmega({ providers: [echoModel()], ...options } as never);
const run = (app: OmegaApp, workflow: ReturnType<typeof counted>["workflow"], input: JsonValue = { a: 1 }, options: object = {}) =>
  app.runWorkflow(workflow, input, cacheOptions(options));

afterEach(() => vi.restoreAllMocks());

describe("app.runWorkflow honours a step's cache by default", () => {
  it("runs a cached step once across two runs with the same input", async () => {
    const app = appWith();
    const { workflow, executions } = counted();
    const first = await run(app, workflow);
    const second = await run(app, workflow);
    expect(executions()).toBe(1);
    expect(second.output).toEqual(first.output);
  });

  it("runs a step with no cache policy every time", async () => {
    const app = appWith();
    const { workflow, executions } = counted({});
    await run(app, workflow);
    await run(app, workflow);
    expect(executions()).toBe(2);
  });

  it("misses for a different input", async () => {
    const app = appWith();
    const { workflow, executions } = counted();
    await run(app, workflow, { a: 1 });
    await run(app, workflow, { a: 2 });
    expect(executions()).toBe(2);
  });

  it("runs the step again once ttlMs has passed", async () => {
    const app = appWith();
    const { workflow, executions } = counted({ cache: { ttlMs: 1000 } });
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await run(app, workflow);
    now += 500;
    await run(app, workflow);
    expect(executions()).toBe(1);
    now += 600;
    await run(app, workflow);
    expect(executions()).toBe(2);
  });

  it("never caches a failed step: the next run runs it again, and a success is cached", async () => {
    const app = appWith();
    const { workflow, executions } = counted({ cache: {} }, true);
    const failed = await run(app, workflow);
    expect(failed.status).not.toBe("succeeded");
    const ok = await run(app, workflow);
    expect(ok.status).toBe("succeeded");
    await run(app, workflow);
    expect(executions()).toBe(2);
  });

  it("does not share the default cache between two apps", async () => {
    const { workflow, executions } = counted();
    await run(appWith(), workflow);
    await run(appWith(), workflow);
    expect(executions()).toBe(2);
  });

  it("keeps one entry apart per org, user and workspace", async () => {
    const app = appWith();
    const { workflow, executions } = counted();
    await run(app, workflow, { a: 1 }, { orgId: "org-a", userId: "u1", workspaceId: "w1" });
    await run(app, workflow, { a: 1 }, { orgId: "org-b", userId: "u1", workspaceId: "w1" });
    await run(app, workflow, { a: 1 }, { orgId: "org-a", userId: "u2", workspaceId: "w1" });
    await run(app, workflow, { a: 1 }, { orgId: "org-a", userId: "u1", workspaceId: "w2" });
    expect(executions()).toBe(4);
    await run(app, workflow, { a: 1 }, { orgId: "org-a", userId: "u1", workspaceId: "w1" });
    expect(executions()).toBe(4);
  });

  it("keeps a run with an explicit session apart from one without", async () => {
    const app = appWith();
    const { workflow, executions } = counted();
    await run(app, workflow, { a: 1 }, { sessionId: "s1" });
    await run(app, workflow, { a: 1 }, { sessionId: "s2" });
    await run(app, workflow, { a: 1 });
    expect(executions()).toBe(3);
  });

  it("resumes with the same cache: a step that runs after a resume reads what an earlier run stored", async () => {
    const app = appWith();
    const { workflow, executions } = counted();
    await run(app, workflow);
    const paused = await run(app, workflow, { a: 1 }, { breakpoints: { before: ["work"] } });
    const saved = await new InMemoryWorkflowRunStore().save({ workflow: workflow.workflow, input: { input: { a: 1 } }, run: paused });
    const resumed = await app.resumeWorkflow(workflow, { a: 1 }, cacheOptions({ checkpoint: workflowRunCheckpoint(saved, "latest") }));
    expect(resumed.status).toBe("succeeded");
    expect(executions()).toBe(1);
  });
});

describe("opting out and replacing the cache", () => {
  it("`nodeCache: false` on a run runs the step each time and leaves the app's cache unused", async () => {
    const app = appWith();
    const { workflow, executions } = counted();
    await run(app, workflow, { a: 1 }, { nodeCache: false });
    await run(app, workflow, { a: 1 }, { nodeCache: false });
    expect(executions()).toBe(2);
    await run(app, workflow);
    await run(app, workflow);
    expect(executions()).toBe(3);
  });

  it("`workflowNodeCache: false` on the app turns the default off, and a run can still pass a cache", async () => {
    const app = appWith({ workflowNodeCache: false });
    const { workflow, executions } = counted();
    await run(app, workflow);
    await run(app, workflow);
    expect(executions()).toBe(2);
    const own = spy();
    await run(app, workflow, { a: 1 }, { nodeCache: own });
    await run(app, workflow, { a: 1 }, { nodeCache: own });
    expect(executions()).toBe(3);
  });

  it("a cache given on a run receives get and set, with the run's own keys", async () => {
    const app = appWith();
    const { workflow, executions } = counted();
    const own = spy();
    await run(app, workflow, { a: 1 }, { nodeCache: own });
    await run(app, workflow, { a: 1 }, { nodeCache: own });
    expect(executions()).toBe(1);
    expect(own.get).toHaveBeenCalledTimes(2);
    expect(own.set).toHaveBeenCalledTimes(1);
  });

  it("a cache given on the app replaces the default", async () => {
    const own = spy();
    const app = appWith({ workflowNodeCache: own });
    const { workflow, executions } = counted();
    await run(app, workflow);
    await run(app, workflow);
    expect(executions()).toBe(1);
    expect(own.set).toHaveBeenCalledTimes(1);
  });

  it("rejects a nodeCache that is not false or a cache", async () => {
    expect(() => appWith({ workflowNodeCache: "yes" })).toThrow(/workflowNodeCache/);
    const { workflow } = counted();
    await expect(run(appWith(), workflow, { a: 1 }, { nodeCache: "yes" })).rejects.toThrow(/nodeCache/);
  });
});
