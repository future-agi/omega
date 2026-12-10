// Prompt options of the understanding pass, the tolerant parser, runUnderstanding's probe and the
// plan matcher's threshold.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_UNDERSTAND_PROBE_CMD, alignPlan, runUnderstanding } from "@omega/core";
import { TASK, main } from "./understanding.ts";

export const EXPECTED = [
  "meta-doubt: false -> true; observed true; prior true",
  "parsed JSON: 1 requirement, 1 edge case",
  "parsed text: sort by signup date; lowercase emails",
  "overlap 0.5: coverage 0.5, gaps lowercase every email address",
  "overlap 0.25: coverage 1, gaps none",
  "own matcher: coverage 1"
];

test("prompt options, parsing and coverage", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});

test("runUnderstanding: the default probe command, a failing probe, and no probe at all", async () => {
  const commands: string[] = [];
  const prompts: string[] = [];
  const generate = async (messages: readonly { content: string }[]) => {
    prompts.push(messages[1]!.content);
    return '{"requirements":["sort"]}';
  };
  await runUnderstanding({ instruction: TASK, generate, probe: async (c) => (commands.push(c), "ls: a.csv") });
  assert.deepEqual(commands, [OMEGA_UNDERSTAND_PROBE_CMD]);
  assert.match(prompts[0]!, /OBSERVED ENVIRONMENT/);
  const failed = await runUnderstanding({ instruction: TASK, generate, probe: async () => { throw new Error("no shell"); } });
  assert.deepEqual(failed.requirements, ["sort"], "a failing probe is skipped");
  assert.ok(!prompts[1]!.includes("OBSERVED ENVIRONMENT"));
  const empty = alignPlan({ requirements: ["  "], planSteps: [] });
  assert.deepEqual(empty, { covered: [], gaps: [], coverageRatio: 1 });
});
