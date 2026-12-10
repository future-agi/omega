// A tree whose nodes must not share one work directory: `nodeWorkDirectory` gives each node its own, asked once per
// node after its child teams settle and before its own society runs. Without it, every node gets `runtimeOptions` as
// given. Real runSocietyTree, mock emergence and decomposition, a recording member executor; no model, no files.
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSocietyTree, type SocietyNodeLifecycleInput } from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const CANDIDATES = [
  { id: "researcher", name: "researcher", capabilities: "research explore" },
  { id: "implementer", name: "implementer", capabilities: "implement build" },
  { id: "critic", name: "critic", capabilities: "review verify" },
];
const TEAM = (goal: string) => ({ goal, successCriteria: [goal], budget: { steps: 4, depthRemaining: 1 }, authorityScope: ["inspect"] });

async function runTree(hook: ((input: SocietyNodeLifecycleInput) => { workDirectory: string; memberWorkDirectories?: { parentDirectory: string } } | undefined) | undefined) {
  const seen: { societyId: string; workDirectory: string | undefined }[] = [];
  const asked: SocietyNodeLifecycleInput[] = [];
  const settled: string[] = [];
  const result = await runSocietyTree({ goal: "Write both parts", successCriteria: ["both parts"],
    budget: { steps: 8, depthRemaining: 2 }, authorityScope: ["inspect"] }, CANDIDATES, { societyId: "root" }, {
    initialSubSocietyCharters: [TEAM("Part alpha"), TEAM("Part beta")],
    runtimeOptions: {
      workDirectory: "/work/shared",
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([{ id: "part", objective: "Write the part", role: "explore", dependsOn: [], successCriterion: "written" }]),
      workerExecutor: async (input) => {
        seen.push({ societyId: input.societyId, workDirectory: input.context.workDirectory });
        return "part written";
      },
    },
    afterNode: (input) => { settled.push(input.nodeId); },
    ...(hook !== undefined ? { nodeWorkDirectory: (input: SocietyNodeLifecycleInput) => { asked.push(input); return hook(input); } } : {}),
  });
  return { result, seen, asked, settled };
}

describe("runSocietyTree nodeWorkDirectory", () => {
  it("gives each node its own work directory, asked once per node after its teams settle", async () => {
    const { result, seen, asked, settled } = await runTree((input) => ({
      workDirectory: input.parentId === undefined ? "/work/root" : `/work/teams/${input.nodeId}`,
      memberWorkDirectories: { parentDirectory: `/work/members/${input.nodeId}` },
    }));
    const rootId = result.rootNode.id;
    const teams = asked.filter((input) => input.parentId !== undefined);
    expect(teams).toHaveLength(2);
    expect(teams.every((input) => input.parentId === rootId && input.depth === 1)).toBe(true);
    // The root is asked once, last: after both of its teams settled.
    expect(asked.filter((input) => input.parentId === undefined).map((input) => input.nodeId)).toEqual([rootId]);
    expect(asked.at(-1)!.nodeId).toBe(rootId);
    for (const team of teams) expect(settled.indexOf(team.nodeId)).toBeLessThan(settled.indexOf(rootId));
    // Each member works in its own node's directory; no member sees the shared one.
    const byNode = new Map(asked.map((input) => [input.nodeId, input.parentId === undefined ? "/work/root" : `/work/teams/${input.nodeId}`]));
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const call of seen) expect(call.workDirectory).not.toBe("/work/shared");
    const teamDirectories = new Set(seen.filter((call) => call.workDirectory!.startsWith("/work/teams/")).map((call) => call.workDirectory));
    expect(teamDirectories).toEqual(new Set(teams.map((team) => byNode.get(team.nodeId))));
    expect(seen.some((call) => call.workDirectory === "/work/root")).toBe(true);
  });

  it("without the hook every node gets runtimeOptions as given", async () => {
    const { seen, asked } = await runTree(undefined);
    expect(asked).toEqual([]);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const call of seen) expect(call.workDirectory).toBe("/work/shared");
  });

  it("a hook that returns undefined keeps runtimeOptions for that node", async () => {
    const { seen } = await runTree((input) => (input.parentId === undefined ? undefined : { workDirectory: `/work/teams/${input.nodeId}` }));
    expect(seen.some((call) => call.workDirectory === "/work/shared")).toBe(true);
    expect(seen.some((call) => call.workDirectory?.startsWith("/work/teams/") === true)).toBe(true);
  });
});
