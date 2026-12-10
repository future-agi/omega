import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runSocietyTree, createMockDecompositionProvider, type Charter, type RunSocietyTreeOptions } from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const charter: Charter = {
  goal: "Answer", successCriteria: ["an answer"], authorityScope: ["answer"], budget: { steps: 5, depthRemaining: 1 },
};
const candidates = [
  { id: "researcher", name: "Researcher", capabilities: "research gather information explore" },
  { id: "reviewer", name: "Reviewer", capabilities: "test verify validate review" },
];
function options(seen: string[], queueFilePath?: string): RunSocietyTreeOptions {
  let id = 0;
  return {
    runId: "tree-run", idGen: () => `generated-${++id}`, maxDepth: 1, maxWallClockMs: 10_000,
    runtimeOptions: {
      roles: [
        { name: "researcher", description: "research gather information", required: true },
        { name: "reviewer", description: "test verify review", required: true },
      ],
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        { id: "answer", objective: "answer the question", role: "explore", dependsOn: [], successCriterion: "an answer" },
      ]),
      workerExecutor: async (input) => { seen.push(input.societyId); return "42"; }, maxPeerRounds: 0,
      ...(queueFilePath === undefined ? {} : { durableDispatch: { enabled: true, resume: true, queueFilePath } }),
    },
  };
}
async function withInheritedId<T>(value: unknown, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "societyId");
  try {
    Object.defineProperty(Object.prototype, "societyId", { configurable: true, writable: true, value });
    return await run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "societyId");
    else Object.defineProperty(Object.prototype, "societyId", previous);
  }
}

// No runSociety mock: the worker identity and durable receipt prove the tree reaches the real flat runtime.
describe("NO-PROTO-6 round 2: tree-to-runtime identity", () => {
  it.each([false, true])("does not turn inherited societyId into an own root/flat identity (durable resume=%s)", async (durable) => {
    const root = mkdtempSync(join(tmpdir(), "omega-tree-own-id-"));
    try {
      const cleanSeen: string[] = [];
      const clean = await runSocietyTree(charter, candidates, {}, options(cleanSeen, durable ? join(root, "clean.jsonl") : undefined));
      expect(clean.rootResult.runResult.status).toBe("completed");
      expect(clean.rootNode.id).toBe("generated-1");
      expect(cleanSeen).toEqual(["generated-1"]);
      for (const inherited of ["inherited-desk", 42]) {
        const seen: string[] = [];
        const polluted = await withInheritedId(inherited, () => runSocietyTree(charter, candidates, {},
          options(seen, durable ? join(root, `polluted-${typeof inherited}.jsonl`) : undefined)));
        expect(polluted.rootNode.id).toBe(clean.rootNode.id);
        expect(polluted.rootNode.base.id).toBe(clean.rootNode.base.id);
        expect(polluted.rootResult.runResult.societyId).toBe(clean.rootResult.runResult.societyId);
        expect(polluted.rootResult.runResult.status).toBe("completed");
        expect(seen).toEqual(cleanSeen);
        if (durable) expect(polluted.rootResult.runResult.durableDispatch?.completed).toBe(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps own and caller-base identities and reads a declared getter once", async () => {
    for (const policy of [{ societyId: "declared-desk" }, Object.create({ societyId: "declared-desk" })]) {
      const seen: string[] = [];
      const result = await withInheritedId("inherited-desk", () => runSocietyTree(charter, candidates, policy, options(seen)));
      expect(result.rootNode.id).toBe("declared-desk");
      expect(result.rootResult.runResult.societyId).toBe("declared-desk");
      expect(seen).toEqual(["declared-desk"]);
    }
    let reads = 0;
    const policy = { get societyId() { return ++reads === 1 ? "captured-desk" : "changed-desk"; } };
    const seen: string[] = [];
    const result = await withInheritedId("inherited-desk", () => runSocietyTree(charter, candidates, policy, options(seen)));
    expect(result.rootNode.id).toBe("captured-desk");
    expect(result.rootResult.runResult.societyId).toBe("captured-desk");
    expect(seen).toEqual(["captured-desk"]);
    expect(reads).toBe(1);
  });

  it.each([null, 42, "", " \t"])("rejects malformed declared identity (%s) before executing a member", async (societyId) => {
    const seen: string[] = [];
    await expect(runSocietyTree(charter, candidates, { societyId } as unknown as { societyId: string }, options(seen)))
      .rejects.toThrow("policy.societyId must be a non-empty string when supplied");
    expect(seen).toEqual([]);
  });
});
