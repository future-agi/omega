// Omega Studio fixture entry `tree` (one file per entry in the Studio fixture project): a verified task tree.
//
//   Ship release <version>        root: too big to check as one step, so it splits; passes once its parts add up
//   ├─ Write the changelog        the certifier fails the first draft and passes the second
//   ├─ Run the test suite         one run hides which half failed, so it splits into the two below
//   │  ├─ Unit tests
//   │  └─ Browser tests
//   ├─ Email the mailing list     pruned: the changelog's second draft finds the release feed replaced it
//   └─ Tag the release            revised to "Tag and sign the release" by the same discovery
//
// The solver and the certifier are scripted (deterministic) functions: no model, no network, the same tree on
// every run. The root's first solve takes ROOT_MS and every other solve SOLVE_MS, so the tree visibly grows while
// the run executes: the root alone, then its four parts, then the two halves of the test suite.
import type { CertifyResult, DecomposeResult, SolveResult, TaskNode } from "@omega/core";
import { defineStudioEntry } from "@omega/studio-protocol";

export const ROOT_MS = 1_000;
export const SOLVE_MS = 400;
export const GOALS = {
  changelog: "Write the changelog",
  tests: "Run the test suite",
  unit: "Unit tests",
  browser: "Browser tests",
  email: "Email the mailing list",
  tag: "Tag the release",
  signedTag: "Tag and sign the release"
} as const;
/** What the certifier says about the changelog's first draft. */
export const FIRST_DRAFT_EVIDENCE = "The breaking change to POST /studio/v1/runs is missing from the changelog.";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const pass = (evidence: string): CertifyResult => ({ verdict: "pass", evidence, certificateKind: "formal" });

export const tree = defineStudioEntry({
  kind: "tree",
  name: "Release check",
  description: "A release split into checked steps (scripted, deterministic).",
  run: async (input, { runTree }) => {
    const version = typeof input.version === "string" && input.version !== "" ? input.version : "0.0.0";
    // Node ids by goal, as the tree reports them after each change (its reorganize port).
    const ids = new Map<string, string>();

    const solve = async (node: TaskNode, feedback: string | undefined): Promise<SolveResult> => {
      await sleep(node.depth === 0 ? ROOT_MS : SOLVE_MS);
      if (node.goal === GOALS.changelog && feedback === undefined) return { output: `Changelog ${version}: the task-tree view.` };
      if (node.goal === GOALS.changelog) {
        return {
          output: `Changelog ${version}: BREAKING: POST /studio/v1/runs takes multitaskStrategy. The task-tree view.`,
          discoveries: [
            { op: "remove", nodeId: ids.get(GOALS.email) ?? "", reason: "the release feed replaces the mailing list" },
            { op: "revise", nodeId: ids.get(GOALS.tag) ?? "", goal: GOALS.signedTag, reason: "releases are signed now" }
          ]
        };
      }
      if (node.goal === GOALS.unit) return { output: { passed: 412, failed: 0 } };
      if (node.goal === GOALS.browser) return { output: { passed: 91, failed: 0, engines: ["chromium", "firefox", "webkit"] } };
      if (node.goal === GOALS.signedTag) return { output: `v${version} (signed)` };
      return { output: `a first try at: ${node.goal}` };
    };

    const certify = async (node: TaskNode): Promise<CertifyResult> => {
      if (node.depth === 0) {
        return node.childIds.length > 0
          ? pass("Every part of the release is checked and they add up.")
          : { verdict: "insufficient", evidence: "A whole release is too big to check as one step.", certificateKind: "none" };
      }
      if (node.goal === GOALS.changelog) {
        return String(node.output).includes("BREAKING") ? pass("Every merged change is listed, the breaking one first.")
          : { verdict: "fail", evidence: FIRST_DRAFT_EVIDENCE, certificateKind: "formal" };
      }
      if (node.goal === GOALS.tests) {
        return node.childIds.length > 0 ? pass("Both halves of the suite passed.")
          : { verdict: "insufficient", evidence: "One run hides which half failed; check the halves apart.", certificateKind: "none" };
      }
      return pass(`Checked: ${node.goal}.`);
    };

    const decompose = async (node: TaskNode): Promise<DecomposeResult> => {
      if (node.depth === 0) {
        return { subgoals: [
          { goal: GOALS.changelog, assignee: "writer" }, { goal: GOALS.tests, assignee: "tester" },
          { goal: GOALS.email, assignee: "writer" }, { goal: GOALS.tag, assignee: "release-bot" }
        ] };
      }
      if (node.goal === GOALS.tests) return { subgoals: [{ goal: GOALS.unit, assignee: "tester" }, { goal: GOALS.browser, assignee: "tester" }] };
      return { subgoals: [] };
    };

    return runTree(`Ship release ${version}`, {
      solve: (node, context) => solve(node, context.feedback),
      certify,
      decompose,
      reorganize: ({ nodes }) => { for (const node of nodes) ids.set(node.goal, node.id); },
      // Discoveries change the live tree, so tasks run one at a time (the core's advice for mutating trees).
      concurrency: 1,
      maxDepth: 2
    });
  }
});
