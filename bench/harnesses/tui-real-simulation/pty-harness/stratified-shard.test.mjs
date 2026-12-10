import assert from "node:assert/strict";
import test from "node:test";
import { GRADEABLE_FAMILIES, interleaveByFamily, selectFamily } from "./stratified-shard.mjs";

test("round-robin interleave balances every prefix", () => {
  const groups = [
    ["a1", "a2", "a3", "a4"],
    ["b1", "b2"],
    ["c1", "c2", "c3"],
  ];
  const merged = interleaveByFamily(groups);
  assert.deepEqual(merged, ["a1", "b1", "c1", "a2", "b2", "c2", "a3", "c3", "a4"]);
  // Any prefix is within one of balanced across the families that still have supply.
  const prefix = merged.slice(0, 6);
  assert.equal(prefix.filter((v) => v.startsWith("a")).length, 2);
  assert.equal(prefix.filter((v) => v.startsWith("b")).length, 2);
  assert.equal(prefix.filter((v) => v.startsWith("c")).length, 2);
});

test("interleave neither drops nor duplicates tasks", () => {
  const groups = [["a1", "a2", "a3"], [], ["c1"]];
  const merged = interleaveByFamily(groups);
  assert.equal(merged.length, 4);
  assert.equal(new Set(merged).size, 4);
});

test("an exhausted family simply drops out of later cycles", () => {
  const merged = interleaveByFamily([["a1", "a2", "a3"], ["b1"]]);
  assert.deepEqual(merged, ["a1", "b1", "a2", "a3"]);
});

/**
 * tau2-telecom was excluded while its grader could not run: the pinned checkout's `.venv`
 * existed but had never been synced, so `uv run --no-sync` raised
 * `ModuleNotFoundError: No module named 'tau2'`. Syncing that venv from the committed
 * `uv.lock` (`uv sync --frozen`, checkout still at TAU2_PINNED_COMMIT) made
 * `node --test tau2-bridge.test.mjs` pass 5/5, which is the exact condition the module
 * documented for re-admission.
 */
test("tau2-telecom is gradeable now that its native bridge runs", () => {
  assert.ok(GRADEABLE_FAMILIES.includes("tau2-telecom"));
});

test("families whose --runnable pool is empty stay out of the gradeable set", () => {
  assert.ok(!GRADEABLE_FAMILIES.includes("appworld"));
  assert.ok(!GRADEABLE_FAMILIES.includes("assistantbench"));
  assert.ok(!GRADEABLE_FAMILIES.includes("spider2"));
  assert.equal(GRADEABLE_FAMILIES.length, 11);
});

test("selectFamily keeps --runnable and --skip-attempted on every invocation", () => {
  let captured = null;
  const fakeRun = (_bin, args) => {
    captured = args;
    return { status: 0, stdout: "[]", stderr: "" };
  };
  selectFamily("webarena", { seed: 3, quota: 25, corpus: "/c.json", runsDir: "/r" }, fakeRun);
  assert.ok(captured.includes("--runnable"), "runnable predicate must not be bypassed");
  assert.ok(captured.includes("--skip-attempted"), "resume must not be bypassed");
  assert.equal(captured[captured.indexOf("--skip-attempted") + 1], "/r");
  assert.equal(captured[captured.indexOf("--family") + 1], "webarena");
  assert.equal(captured[1], "3");
  assert.equal(captured[2], "25");
});

test("selectFamily refuses to silently swallow a select-batch failure", () => {
  const fakeRun = () => ({ status: 1, stdout: "", stderr: "boom" });
  assert.throws(
    () => selectFamily("bfcl", { seed: 1, quota: 5, corpus: "/c.json", runsDir: "/r" }, fakeRun),
    /select-batch failed for bfcl/u,
  );
});
