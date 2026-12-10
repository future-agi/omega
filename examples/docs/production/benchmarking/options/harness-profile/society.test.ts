// What society does to one task: flat decomposes first; verified accepts only a passing check.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SocietyRunResult } from "@omega/core";
import { done, standInModel, writeThenAnswer, type StandInModel } from "../stand-in-model.ts";
import { main } from "./society.ts";

test("flat asks a planner first; verified completes only when verifyCommand passes", async (t) => {
  const models: StandInModel[] = [];
  const { flat, checked, unchecked, dirs } = await main(() => {
    models.push(models.length === 0 ? standInModel([
      {
        content: JSON.stringify({
          mode: "society",
          rationale: "Choose accommodation, then plan the first day's itinerary.",
          chainReason: "Day one's itinerary depends on the hotel's location.",
          subtasks: [
            {
              id: "subtask-1", objective: "Book a hotel", role: "explore", owner: "harness:researcher",
              dependsOn: [], successCriterion: "A hotel is selected."
            },
            {
              id: "subtask-2", objective: "Plan day one", role: "implement", owner: "harness:implementer",
              dependsOn: ["subtask-1"], successCriterion: "Day one has an itinerary."
            }
          ]
        })
      },
      done
    ]) : writeThenAnswer());
    return models.at(-1)!;
  });
  t.after(() => Object.values(dirs).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  // flat: the first model call plans the members; the members then run as the benchmark agent.
  const names = models[0]!.requests.map((request) => request.agent.name);
  assert.equal(names[0], "Society Planner");
  assert.equal(models[0]!.requests[0]!.agent.id, "society-goal-planner");
  assert.ok(names.includes("Omega Harness Agent"));
  assert.equal(flat.taskId, "trip");
  // A malformed plan must not silently make this example exercise the runtime's fallback lanes.
  const { society } = flat.transcriptRef as { society: SocietyRunResult };
  assert.equal(society.planSubstituted, undefined, "flat runs the planner's subtasks, not fallback lanes");
  assert.deepEqual(society.dispatchedSubtasks, [
    { id: "subtask-1", objective: "Book a hotel" },
    { id: "subtask-2", objective: "Plan day one" }
  ]);

  // verified: the same file is written both times; only the task with a check command can pass.
  // Both runs wrote out.txt: the difference is the check, not the work.
  assert.ok(Object.values(dirs).every((dir) => existsSync(join(dir, "out.txt"))));
  assert.deepEqual([checked.status, checked.output], ["completed", "Done."]);
  assert.deepEqual([unchecked.status, unchecked.error], ["failed", "root unverified"]);
});
