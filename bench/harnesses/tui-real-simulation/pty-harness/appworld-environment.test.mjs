import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  APPWORLD_FAMILY,
  APPWORLD_STATE_CHECK_KIND,
  APPWORLD_UNMET_REQUIREMENT,
  appworldPaths,
  appworldTaskIsRunnable,
  defaultAppWorldRoot,
  evaluateAppWorldTask,
  isAppWorldTask,
  makeAppWorldEnvironmentPlan,
  parseAppWorldReport,
  readAppWorldTaskMaterial,
} from "./appworld-environment.mjs";

test("isAppWorldTask discriminates the family", () => {
  assert.equal(isAppWorldTask({ family: APPWORLD_FAMILY }), true);
  assert.equal(isAppWorldTask({ family: "spider2" }), false);
});

test("parseAppWorldReport reduces the official TestTracker report", () => {
  assert.deepEqual(parseAppWorldReport({ success: true, pass_count: 3, fail_count: 0, num_tests: 3 }), {
    ok: true, success: true, passCount: 3, failCount: 0, numTests: 3,
  });
  assert.equal(parseAppWorldReport({ success: false }).success, false);
  assert.equal(parseAppWorldReport({}).ok, false);
  assert.equal(parseAppWorldReport(null).ok, false);
});

test("non-AppWorld tasks return undefined (chainable)", () => {
  assert.equal(evaluateAppWorldTask({ family: "gaia" }), undefined);
});

test("without a driven-world report, grading fails closed with the precise unmet requirement", () => {
  const r = evaluateAppWorldTask({ id: "appworld-024c982_1", family: APPWORLD_FAMILY });
  assert.equal(r.kind, APPWORLD_STATE_CHECK_KIND);
  assert.equal(r.pass, false);
  assert.equal(r.error, APPWORLD_UNMET_REQUIREMENT);
  assert.equal(r.evidence.failClosed, true);
});

test("with an official report, pass mirrors TestTracker.success", () => {
  const good = evaluateAppWorldTask({ id: "appworld-x", family: APPWORLD_FAMILY }, {}, { report: { success: true, num_tests: 2, pass_count: 2, fail_count: 0 } });
  assert.equal(good.pass, true);
  assert.equal(good.evidence.success, true);
  assert.equal(good.evidence.referenceValuesRedacted, true);

  const bad = evaluateAppWorldTask({ id: "appworld-x", family: APPWORLD_FAMILY }, {}, { report: { success: false, num_tests: 2, pass_count: 1, fail_count: 1 } });
  assert.equal(bad.pass, false);
});

const tasksDir = appworldPaths(defaultAppWorldRoot()).tasksDir;
const sampleTask = "024c982_1";
const materialReady = existsSync(resolve(tasksDir, sampleTask, "specs.json"));

test("real task material reads instruction; runnable classification is honest", { skip: !materialReady ? "appworld data cache not present" : false }, () => {
  const material = readAppWorldTaskMaterial(resolve(tasksDir, sampleTask));
  assert.equal(material.taskId, sampleTask);
  assert.ok(material.instruction.length > 0);
  // Shared snapshot strips solution code, so the task is not runnable here.
  assert.equal(material.hasSolution, false);
  const task = { id: `appworld-${sampleTask}`, family: APPWORLD_FAMILY, appworld: { taskId: sampleTask } };
  assert.equal(appworldTaskIsRunnable(task), false);
  const plan = makeAppWorldEnvironmentPlan(task);
  assert.equal(plan.status, "blocked");
  assert.equal(plan.reason, APPWORLD_UNMET_REQUIREMENT);
});
