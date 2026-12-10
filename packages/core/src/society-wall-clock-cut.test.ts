import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyCandidate } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "a", name: "A", capabilities: "research gather information explore planning" },
  { id: "b", name: "B", capabilities: "implement write code build execute" },
  { id: "c", name: "C", capabilities: "test verify review critique validate" }
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true }
];
const chain = createMockDecompositionProvider([
  { id: "subtask-1", objective: "Explore and gather information", role: "explore", dependsOn: [], successCriterion: "gathered" },
  { id: "subtask-2", objective: "Implement based on research", role: "implement", dependsOn: ["subtask-1"], successCriterion: "done" },
  { id: "subtask-3", objective: "Test the implementation", role: "test", dependsOn: ["subtask-2"], successCriterion: "tested" }
]);

async function run(sleepMs: number, maxWallClockMs: number) {
  const started: string[] = [];
  const t0 = Date.now();
  const result = await runSociety(
    "Explore then implement then test",
    CANDIDATES,
    { societyId: `wall-${sleepMs}-${maxWallClockMs}`, tenantId: "t" },
    {
      roles: ROLES,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: chain,
      workerExecutor: async (input) => {
        started.push(input.subtaskId);
        await new Promise((r) => setTimeout(r, sleepMs));
        return `artifact[${input.subtaskId}]`;
      },
      termination: { maxRounds: 10, maxMessages: 100, maxWallClockMs, maxStallRounds: 3, perSubtaskMs: 60_000 }
    }
  );
  return { result, started, wallMs: Date.now() - t0 };
}

describe("society wall-clock budget", () => {
  it("a cut INSIDE a subtask sets terminatedBy and does not report completed", async () => {
    const { result, started, wallMs } = await run(500, 700);
    expect(started).toEqual(["subtask-1", "subtask-2"]);
    expect(result.terminatedBy).toBe("maxWallClockMs:700");
    expect(result.status).not.toBe("completed");
    expect(wallMs).toBeLessThan(2_500);
  }, 15_000);

  it("a cut inside the LAST subtask (no later dispatch to notice it) still sets terminatedBy", async () => {
    const { result, started } = await run(300, 700);
    expect(started).toEqual(["subtask-1", "subtask-2", "subtask-3"]);
    expect(result.terminatedBy).toBe("maxWallClockMs:700");
    expect(result.status).not.toBe("completed");
  }, 15_000);

  it("a cut BETWEEN subtasks sets terminatedBy and never starts the next subtask", async () => {
    const { result, started } = await run(120, 100);
    expect(started).toEqual(["subtask-1"]);
    expect(result.terminatedBy).toBe("maxWallClockMs:100");
    expect(result.status).not.toBe("completed");
  }, 15_000);
});
