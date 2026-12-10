// The tree adapters' defaults: a society's deliverable, the goal a society is given (with the repair
// text on a retry), the decomposer's bounds, the sibling digest, and the memory a verified society
// solver keeps when none is passed.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collaborationDigest,
  createVerifiedSocietySolver,
  finalText,
  subSocietyNodeSolver,
  type SocietyRunResult,
  type TaskNode
} from "@omega/core";
import { main } from "./adapters.ts";

export const EXPECTED = [
  "society node: verified; deliverable keys artifact, status",
  "decomposer: Draft, Review, Publish; unparseable gives 0",
  'digest: ALREADY-VERIFIED sibling results you may BUILD ON (do not redo them; use them): | - Draft: "draft v1"'
];

test("a society solves a node; the decomposer is bounded; only verified siblings are shared", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});

test("the default goal carries verified siblings and the rejected attempt's evidence", async () => {
  const goals: string[] = [];
  const solve = subSocietyNodeSolver({
    candidatesFor: () => [],
    runSocietyImpl: async (goal) => {
      goals.push(goal);
      return { mergedArtifact: "done", status: "completed" } as unknown as SocietyRunResult;
    },
    deliverableFrom: (result) => ({ text: result.mergedArtifact })
  });
  const node = { id: "n2", goal: "Review", depth: 1, status: "pending", attempts: 1, childIds: [] } as TaskNode;
  const draft = { ...node, id: "n1", goal: "Draft", status: "verified", output: "v1" } as TaskNode;
  const out = await solve(node, { siblings: [draft], feedback: "missing the changelog link" });
  assert.deepEqual(out, { output: { text: "done" }, claim: "done" });
  assert.match(goals[0]!, /^Review\n\nALREADY-VERIFIED sibling results/);
  assert.match(goals[0]!, /A PRIOR ATTEMPT WAS REJECTED by an executed check\. .*\nmissing the changelog link$/s);
  assert.equal(finalText({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } as never), "ab");
  const long = collaborationDigest([{ ...draft, output: "x".repeat(1000) }]);
  assert.equal(long.split("\n").at(-1), `- Draft: "${"x".repeat(399)}`, "a sibling's output is cut to 400 characters");
});

test("a solver's default memory is shared by its solve calls: the same goal is recalled and checked again", async () => {
  let input = "report-march.csv";
  const calls = { solve: 0, certify: 0 };
  const parts = {
    solve: async () => (calls.solve++, { output: `summary of ${input}` }),
    certify: async () => {
      calls.certify++;
      return { verdict: "pass" as const, evidence: "ok", certificateKind: "execute" as const };
    },
    decompose: async () => ({ subgoals: [] })
  };
  const solver = createVerifiedSocietySolver(parts); // no memory option
  await solver.solve("Summarize the input");
  input = "report-april.csv";
  const april = await solver.solve("Summarize the input");
  assert.equal(april.root.recalled, true);
  assert.equal(april.root.output, "summary of report-march.csv", "April's call gets March's answer");
  assert.equal(april.verified, true, "reported as verified");
  assert.deepEqual(calls, { solve: 1, certify: 2 }, "the recall was not solved, but it was checked again, by a certify that passes anything");

  const fresh = await createVerifiedSocietySolver(parts).solve("Summarize the input");
  assert.equal(fresh.root.output, "summary of report-april.csv", "a new solver starts with empty memory");
  const keyed = createVerifiedSocietySolver({ ...parts, contextOf: () => ({ input }) });
  await keyed.solve("Summarize the input");
  input = "report-may.csv";
  const may = await keyed.solve("Summarize the input");
  assert.equal(may.root.recalled, undefined);
  assert.equal(may.root.output, "summary of report-may.csv", "with contextOf, a new input is solved");
});
