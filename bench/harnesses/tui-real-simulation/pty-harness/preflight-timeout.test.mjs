import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  cycleTaskTimeoutArgs,
  preflightOuterTimeoutMs,
  preflightTimeoutArgs,
} from "./preflight-timeout.mjs";

test("preflight keeps its default timeout when the cycle has no override", () => {
  assert.deepEqual(preflightTimeoutArgs(undefined), []);
  assert.equal(preflightOuterTimeoutMs(60_000), 105_000);
});

test("no-timeout removes both preflight deadlines", () => {
  assert.deepEqual(preflightTimeoutArgs(0), ["--timeout", "0"]);
  assert.deepEqual(cycleTaskTimeoutArgs(0), ["--no-timeout"]);
  assert.equal(preflightOuterTimeoutMs(0), undefined);
  assert.equal(preflightOuterTimeoutMs(-1), undefined);
});

test("a finite cycle timeout reaches both task and preflight commands", () => {
  assert.deepEqual(preflightTimeoutArgs(90_000), ["--timeout", "90000"]);
  assert.deepEqual(cycleTaskTimeoutArgs(90_000), ["--task-timeout", "90000"]);
});

test("run-cycle applies the task timeout policy to provider preflight", () => {
  const source = readFileSync(resolve(import.meta.dirname, "run-cycle.mjs"), "utf8");
  assert.match(source, /preflight-backend\.mjs[\s\S]*\.\.\.preflightTimeoutArgs\(taskTimeout\)/u);
  assert.match(source, /live-batch-readiness\.mjs[\s\S]*\.\.\.cycleTaskTimeoutArgs\(taskTimeout\)/u);
});
