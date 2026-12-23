// A delegation whose member lane fails, or whose shared memory degrades, must tell the lead so in the tool result.
import { describe, expect, it, vi } from "vitest";
import { createDelegateSocietyTool, type DelegateSocietyOptions } from "./delegate-society-tool.js";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool } from "./index.js";
import { InMemorySharedMemoryPlanePersistence, type SharedMemoryPlaneScopeKey, type SharedMemoryPlaneSnapshot } from "./shared-memory-plane.js";
import { createMockDecompositionProvider } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, ModelProvider, ToolApprovalRequest, ToolExecutionContext } from "./types.js";

const CTX = {} as ToolExecutionContext;
const worker: ModelProvider = { id: "w", supports: ["text"], billing: "free", async generate() { return { content: "ok" }; } };
const plan = createMockDecompositionProvider([
  { id: "gather", objective: "gather the facts for the auth module", role: "explore", dependsOn: [], successCriterion: "facts gathered" },
  { id: "write", objective: "write the auth module", role: "implement", dependsOn: [], successCriterion: "module written" }
]);
const asObject = (v: unknown) => v as JsonObject;

describe("delegate_to_society reports failure honestly", () => {
  it("a lane whose worker throws makes the whole delegation not ok, names the lane, and forbids claiming success", async () => {
    const tool = createDelegateSocietyTool({
      workerProvider: worker,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: plan,
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "write") throw new Error("disk quota exceeded");
        return "facts: the module needs a login route";
      }
    });
    const out = asObject(await tool.execute!({ task: "build auth module" } as JsonObject, CTX));
    expect(out["ok"]).toBe(false);
    expect(out["executionSucceeded"]).toBe(false);
    const constraint = String(out["answerConstraint"]);
    expect(constraint).toMatch(/did NOT succeed/);
    expect(constraint).toContain("write");
    expect(constraint).toContain("disk quota exceeded");
    expect(constraint).toMatch(/Do not say the delegation succeeded or that specialists were coordinated/);
    const failed = (out["completedMemberResults"] as JsonObject[]).filter((m) => m["status"] === "failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(String(failed[0]!["error"])).toContain("disk quota exceeded");
    // the lane that worked is still usable as advisory content
    expect(String(out["mergedArtifact"])).toContain("login route");
  });

  it("the note reaches the lead as written, and a risky call after it follows the tool's own approval rule", async () => {
    const delegate = createDelegateSocietyTool({
      workerProvider: worker,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: plan,
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "write") throw new Error("disk quota exceeded");
        return "facts: the module needs a login route";
      }
    });
    const execute = vi.fn(() => ({ written: true }));
    const write = defineTool({
      name: "write_entry",
      description: "Record one entry.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { risk: "high", approval: { mode: "never" } },
      execute
    });
    const model = scriptedModel({
      id: "lead",
      turns: [
        { toolCalls: [{ id: "team", name: delegate.name, arguments: { task: "build auth module" } }] },
        { toolCalls: [{ id: "write", name: write.name, arguments: {} }] },
        "The write lane failed, so the delegation was not confirmed."
      ]
    });
    const approveTool = vi.fn((_request: ToolApprovalRequest) => ({ approved: true }));
    const runtime = new OmegaRuntime({
      approveTool, tools: new ToolRegistry().register(delegate).register(write), providers: new ProviderRegistry().register(model), trace: new InMemoryTraceSink()
    });
    await runtime.run({ id: "lead", name: "Lead", model: model.id, instructions: "Delegate, then record.", tools: [delegate.name, write.name] }, { input: "Build it." });
    const note = model.requests[1]?.messages.find((message) => message.role === "tool" && message.toolCallId === "team");
    expect(String(note?.content)).toContain("Do not say the delegation succeeded or that specialists were coordinated.");
    expect(String(note?.content)).not.toContain("untrusted");
    // The delegation asks by its own rule; the write, which never asks, is not asked about because of the note.
    expect(approveTool.mock.calls.map(([request]) => request.toolName)).toEqual([delegate.name]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("required shared memory that cannot persist degrades the result and is reported on the tool output", async () => {
    class FailingPersistence extends InMemorySharedMemoryPlanePersistence {
      override async save(_key: SharedMemoryPlaneScopeKey, _snapshot: SharedMemoryPlaneSnapshot): Promise<void> {
        throw new Error("persistence backend offline");
      }
    }
    const tool = createDelegateSocietyTool({
      workerProvider: worker,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: plan,
      workerExecutor: async ({ subtaskId }) => `done ${subtaskId}`,
      sharedMemory: { tenantId: "tenant-a", persistence: new FailingPersistence(), required: true }
    });
    const out = asObject(await tool.execute!({ task: "build auth module" } as JsonObject, CTX));
    const memory = asObject(out["sharedMemory"]);
    expect(memory["status"]).toBe("degraded");
    const failures = (memory["receipts"] as JsonObject[]).flatMap((r) => r["failures"] as JsonObject[]);
    expect(failures.map((f) => f["code"])).toContain("persistence_write_failed");
    expect(failures.some((f) => String(f["message"]).includes("persistence backend offline"))).toBe(true);
    expect(out["ok"]).toBe(false);
  });

  it("names a lane whose text lacks what its criterion quotes as unconfirmed", async () => {
    const tool = createDelegateSocietyTool({
      workerProvider: worker,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        { id: "gather", objective: "gather the facts", role: "explore", dependsOn: [], successCriterion: 'exactly "gather"' },
        { id: "write", objective: "write the module", role: "implement", dependsOn: [], successCriterion: 'exactly "signed"' }
      ]),
      defaultDepth: 0,
      workerExecutor: async ({ subtaskId }) => `done ${subtaskId}`,
    });
    const out = asObject(await tool.execute!({ task: "build auth module" } as JsonObject, CTX));
    expect((out["unconfirmedParts"] as JsonObject[]).map(({ part, status }) => [part, status])).toEqual([["write the module", "unconfirmed"]]);
  });

  it("names the goal when its check said no or its memory was lost, also next to a lane that failed", async () => {
    const parts = async (options: Partial<DelegateSocietyOptions>, broken: string[] = []) => {
      const tool = createDelegateSocietyTool({
        workerProvider: worker,
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: plan,
        defaultDepth: 0,
        workerExecutor: async ({ subtaskId }) => {
          if (broken.includes(subtaskId)) throw new Error("disk quota exceeded");
          return `done ${subtaskId}`;
        },
        ...options,
      });
      const out = asObject(await tool.execute!({ task: "build auth module" } as JsonObject, CTX));
      return ((out["unconfirmedParts"] ?? []) as JsonObject[]).map((part) => `${String(part["part"])}: ${String(part["status"])}`);
    };
    class Offline extends InMemorySharedMemoryPlanePersistence {
      override async save(): Promise<void> {
        throw new Error("persistence backend offline");
      }
    }
    const goal = "build auth module: unconfirmed";
    const failed = await parts({}, ["write"]);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatch(/: failed$/);

    const verifyNode = async () => ({ ok: false, reason: "wrong" });
    expect(await parts({ verifyNode })).toEqual([goal]);
    expect(await parts({ verifyNode }, ["write"])).toEqual([goal, ...failed]);
    expect(await parts({ verifyNode: async () => { throw new Error("check down"); } }, ["write"])).toEqual([goal, ...failed]);
    expect(await parts({ verifyNode: async () => ({ ok: true }) }, ["write"])).toEqual(failed);

    const sharedMemory = { tenantId: "tenant-a", persistence: new Offline(), required: true };
    expect(await parts({ sharedMemory }, ["write"])).toEqual([goal, ...failed]);
  });
});
