import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyRuntimeOptions } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const candidates = [
  { id: "researcher", name: "Researcher", capabilities: "research gather information explore" },
  { id: "reviewer", name: "Reviewer", capabilities: "test verify validate review" },
];
function options(extra: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  let id = 0;
  return {
    roles: [
      { name: "researcher", description: "research gather information", required: true },
      { name: "reviewer", description: "test verify review", required: true },
    ],
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider([
      { id: "answer", objective: "answer the question", role: "explore", dependsOn: [], successCriterion: "an answer" },
    ]),
    workerExecutor: async () => "42", maxPeerRounds: 0, idGen: () => `generated-${++id}`,
    ...extra,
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

describe("NO-PROTO-6: one declared society identity", () => {
  it("ignores an inherited id for fresh runs and preserves own and caller-base ids", async () => {
    const fresh = await runSociety("Answer", candidates, {}, options());
    expect(fresh.status).toBe("completed");
    expect(fresh.societyId).toMatch(/^generated-/);
    for (const inherited of ["inherited-desk", 42]) {
      const polluted = await withInheritedId(inherited, () => runSociety("Answer", candidates, {}, options()));
      expect(polluted.status).toBe(fresh.status);
      expect(polluted.societyId).toBe(fresh.societyId);
    }
    const own = await runSociety("Answer", candidates, { societyId: "own-desk" }, options());
    expect(own.status).toBe("completed");
    expect(own.societyId).toBe("own-desk");
    const pollutedOwn = await withInheritedId("inherited-desk", () => runSociety("Answer", candidates, { societyId: "own-desk" }, options()));
    expect(pollutedOwn.status).toBe(own.status);
    expect(pollutedOwn.societyId).toBe(own.societyId);
    expect((await runSociety("Answer", candidates, Object.create({ societyId: "base-desk" }), options())).societyId).toBe("base-desk");
  });

  it("does not let an inherited id satisfy durable resume, before any worker runs", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-no-proto-id-"));
    let ran = 0;
    const run = () => runSociety("Answer", candidates, {}, options({
      workerExecutor: async () => { ran += 1; return "42"; },
      durableDispatch: { enabled: true, resume: true, queueFilePath: join(root, "queue.jsonl") },
    }));
    try {
      await expect(run()).rejects.toThrow("durableDispatch.resume needs the societyId of the run to resume");
      await expect(withInheritedId("inherited-desk", run)).rejects.toThrow("durableDispatch.resume needs the societyId of the run to resume");
      expect(ran).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the same captured getter value for the resume guard and resulting identity", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-no-proto-id-"));
    let reads = 0;
    const policy = { get societyId() { reads += 1; return reads === 1 ? "own-desk" : "changed-desk"; } };
    try {
      const result = await withInheritedId("inherited-desk", () => runSociety("Answer", candidates, policy, options({
        durableDispatch: { enabled: true, resume: true, queueFilePath: join(root, "queue.jsonl") },
      })));
      expect(result.status).toBe("completed");
      expect(result.societyId).toBe("own-desk");
      expect(reads).toBe(1);
      expect(result.durableDispatch?.completed).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([null, 42, "", " \t"])("refuses malformed own ids (%s) instead of using them as identities", async (societyId) => {
    let ran = 0;
    await expect(runSociety("Answer", candidates, { societyId } as unknown as { societyId: string }, options({
      workerExecutor: async () => { ran += 1; return "42"; },
    }))).rejects.toThrow("policy.societyId must be a non-empty string when supplied");
    expect(ran).toBe(0);
  });
});
