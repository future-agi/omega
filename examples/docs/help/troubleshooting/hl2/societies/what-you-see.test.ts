// Pins every message the Societies and subagents troubleshooting page quotes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CANDIDATES, PLAN, ROLES } from "./crew.ts";
import { CASES, main } from "./what-you-see.ts";

export const EXPECTED: Readonly<Record<string, string>> = {
  "illegal-transition":
    "SocietySchedulerError (ILLEGAL_ASSIGNMENT_TRANSITION): SocietyScheduler: illegal assignment transition assigned -> completed for release-crew-work-1.",
  placeholder: "status: completed\nartifact:research:ana\n---\nartifact:review:cy",
  "no-worker":
    "TypeError: runSociety needs a workerProvider or a workerExecutor: without one no model runs and every member returns a placeholder artifact. Pass placeholderWorkers: true to run with placeholders (tests, dry runs).",
  "worker-error":
    "status: failed\nworker-error:research:ana:No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.",
  "wall-clock": "status: failed, terminatedBy: maxWallClockMs:300",
  "delegate-depth": "TypeError: defaultDepth must be an integer from 0 to 3",
  "subagent-exit": 'status: failed, exit 3, stderr: "lint failed: 3 errors"',
  "subagent-missing": 'status: failed, exit 1, stderr: "spawn code-reviewer ENOENT"',
  "subagent-timeout": 'status: timed_out, exit 1, stderr: ""',
  "not-git":
    "Not a git work tree: <dir>. Patch capture needs a git repository; run inside a repo or omit --capture-patch.\n(exit status 1)"
};

test("the crew has two candidates, two roles and a two-step plan", () => {
  assert.deepEqual([CANDIDATES.length, ROLES.length, PLAN.map((step) => step.id)], [2, 2, ["research", "review"]]);
});

test("every case prints the text the page quotes", async () => {
  assert.deepEqual(Object.keys(CASES).sort(), Object.keys(EXPECTED).sort());
  for (const [name, text] of Object.entries(EXPECTED)) assert.equal(await main(name), text, name);
});
