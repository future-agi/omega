import { describe, expect, it } from "vitest";
import { clipArtifactWithMarker, createMockDecompositionProvider, runSociety } from "./index.js";

describe("society dependency handoff", () => {
  it("clipArtifactWithMarker keeps head and tail and says what was cut", () => {
    const out = clipArtifactWithMarker("a".repeat(100) + "b".repeat(100), 50);
    expect(out.startsWith("a")).toBe(true);
    expect(out.endsWith("b")).toBe(true);
    expect(out).toContain("150 of 200 characters omitted");
    expect(clipArtifactWithMarker("short", 50)).toBe("short");
  });

  it("a reviewer sees every item of a 5,000 character dependency artifact", async () => {
    const item = (n: number) => `ITEM-${n}-START ` + "x".repeat(800) + ` ITEM-${n}-END\n`;
    const research = [1, 2, 3, 4, 5, 6].map(item).join("");
    let seen = "";
    await runSociety(
      "List six items then review them",
      [
        { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
        { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" },
      ],
      { societyId: "clip-test" },
      {
        roles: [
          { name: "researcher", description: "gathers facts from primary sources", required: true },
          { name: "reviewer", description: "checks claims for errors and gaps", required: true },
        ],
        decompositionProvider: createMockDecompositionProvider([
          { id: "research", objective: "List six items", role: "explore", dependsOn: [], successCriterion: "six items" },
          { id: "review", objective: "Check every item", role: "review", dependsOn: ["research"], successCriterion: "checked" },
        ]),
        maxPeerRounds: 0,
        workerExecutor: async ({ subtaskId, context }: any) => {
          if (subtaskId === "research") return research;
          seen = context.dependencyContext;
          return "reviewed";
        },
      } as any,
    );
    for (const n of [1, 2, 3, 4, 5, 6]) expect(seen).toContain(`ITEM-${n}-START`);
  });
});
