// End to end: a society answers with WRONG code; the real confined run fails it; the tree grows a repair node whose
// worker sees the failure; the repaired code passes. Real kernel confinement (macOS): node by default, through the
// confined runner the shared tools use; python only under OMEGA_SOCIETY_VERIFY_UNCONFINED=1, in its temp folder.
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSocietyTree, type Charter } from "@omega/core";
import { createExecutionVerifier, type ExecutionVerifierOptions } from "./execution-verifier.js";

const confined = process.platform === "darwin";
const candidates = [
  { id: "a", name: "Researcher", capabilities: "research explore" },
  { id: "b", name: "Implementer", capabilities: "implement code" },
  { id: "c", name: "Critic", capabilities: "review verify" }
];
const lanesFor = (lang: string) => [
  { id: "compute", objective: `Compute 6 times 7 in ${lang}`, role: "implement" as const, dependsOn: [], successCriterion: "prints 42" },
  { id: "check", objective: `Review the ${lang}`, role: "review" as const, dependsOn: ["compute"], successCriterion: "reviewed" }
];

async function repairRun(lang: "python" | "node", answers: { readonly wrong: string; readonly fixed: string }, options: ExecutionVerifierOptions) {
  const societyId = `${lang}-repair`;
  const charter: Charter = { goal: "Compute 6 times 7", successCriteria: ["prints 42"], budget: { steps: 6, depthRemaining: 2 }, authorityScope: ["compute"] };
  const objectives: string[] = [];
  const verdicts: Array<{ ok: boolean; reason?: string }> = [];
  const realVerify = createExecutionVerifier({ async run() { throw new Error("the block never runs in the caller sandbox"); } }, options);
  const tree = await runSocietyTree(charter, candidates, { societyId }, {
    runtimeOptions: {
      decompositionProvider: createMockDecompositionProvider(lanesFor(lang)),
      workerExecutor: async ({ objective, societyId: from }) => {
        objectives.push(`${from}:${objective}`);
        return from !== societyId ? answers.fixed : answers.wrong; // the grown repair node answers right, the root team wrong
      }
    },
    verifyNode: async (input) => {
      const verdict = await realVerify(input);
      verdicts.push(verdict);
      return verdict;
    }
  });
  return { tree, objectives, verdicts, societyId };
}

describe.skipIf(!confined)("a wrong answer causes a repair turn", () => {
  it("by default, a wrong node answer fails on the real exit code, grows a repair node, and ends verified", async () => {
    const { tree, objectives, verdicts, societyId } = await repairRun("node", {
      wrong: "Answer:\n```node\nif (6 * 7 !== 43) { console.error('wrong constant'); process.exit(1); }\n```",
      fixed: "Fixed:\n```node\nif (6 * 7 !== 42) process.exit(1);\nconsole.log(6 * 7);\n```"
    }, {});
    expect(verdicts[0]).toMatchObject({ ok: false });
    expect(verdicts[0]!.reason).toMatch(/execution FAILED \(node, exit 1\).*wrong constant/);
    expect(objectives.some((o) => !o.startsWith(`${societyId}:`))).toBe(true); // a repair node's worker ran
    expect(tree.events.some((e) => e.kind === "agent.society.expanded")).toBe(true);
    expect(tree.rootResult.succeeded).toBe(true);
    expect(verdicts.some((v) => v.ok && v.reason === "execution passed (node, exit 0, confined: reads only its folder, no network)")).toBe(true);
  }, 120000);

  it("with OMEGA_SOCIETY_VERIFY_UNCONFINED=1, a wrong python answer fails on the real exit code, grows a repair node, and ends verified", async () => {
    const { tree, objectives, verdicts, societyId } = await repairRun("python", {
      wrong: "Answer:\n```python\nassert 6 * 7 == 43, 'wrong constant'\nprint(6 * 7)\n```",
      fixed: "Fixed:\n```python\nassert 6 * 7 == 42\nprint(6 * 7)\n```"
    }, { env: { OMEGA_SOCIETY_VERIFY_UNCONFINED: "1" } });
    expect(verdicts[0]).toMatchObject({ ok: false });
    expect(verdicts[0]!.reason).toMatch(/execution FAILED \(python, exit 1\).*wrong constant/);
    expect(objectives.some((o) => !o.startsWith(`${societyId}:`))).toBe(true); // a repair node's worker ran
    expect(tree.events.some((e) => e.kind === "agent.society.expanded")).toBe(true);
    expect(tree.rootResult.succeeded).toBe(true);
    expect(verdicts.some((v) => v.ok && /execution passed \(python/.test(v.reason ?? ""))).toBe(true);
  }, 120000);
});
