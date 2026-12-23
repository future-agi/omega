import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeTestFiles, knownFailures, ranSomething } from "./bridge-tests.mjs";

test("each file that bridge-tests-known-failures.json names is a test file of the bridge, named once", () => {
  const files = new Set(bridgeTestFiles());
  const known = knownFailures();
  assert.deepEqual(
    known.filter((file) => !files.has(file)),
    [],
  );
  assert.equal(new Set(known).size, known.length);
});

test("a file counts as run only when one of its tests was not skipped", () => {
  assert.equal(ranSomething("Ran 5 tests in 0.010s\n\nOK\n"), true);
  assert.equal(ranSomething("Ran 5 tests in 0.010s\n\nOK (skipped=4)\n"), true);
  assert.equal(
    ranSomething("Ran 5 tests in 0.010s\n\nOK (expected failures=1, skipped=3)\n"),
    true,
  );
  assert.equal(ranSomething("PASS the bridge starts\n"), true);
  assert.equal(ranSomething("Ran 5 tests in 0.010s\n\nOK (skipped=5)\n"), false);
  assert.equal(ranSomething("Ran 0 tests in 0.000s\n\nOK\n"), false);
  assert.equal(ranSomething(""), false);
});
