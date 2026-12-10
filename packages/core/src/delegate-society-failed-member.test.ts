// A delegation whose member lane fails, or whose shared memory degrades, must tell the lead so in the tool result.
import { describe, expect, it } from "vitest";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import { InMemorySharedMemoryPlanePersistence, type SharedMemoryPlaneScopeKey, type SharedMemoryPlaneSnapshot } from "./shared-memory-plane.js";
import { createMockDecompositionProvider } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { JsonObject, ModelProvider, ToolExecutionContext } from "./types.js";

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
    expect(constraint).toMatch(/Do not tell the user the delegation succeeded/);
    const failed = (out["completedMemberResults"] as JsonObject[]).filter((m) => m["status"] === "failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(String(failed[0]!["error"])).toContain("disk quota exceeded");
    // the lane that worked is still usable as advisory content
    expect(String(out["mergedArtifact"])).toContain("login route");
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
});
