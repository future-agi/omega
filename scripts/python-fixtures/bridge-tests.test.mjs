import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeTestFiles, knownFailures, listedFailures, ranSomething } from "./bridge-tests.mjs";

test("each file that bridge-tests-known-failures.json names is a test file of the bridge, with a reason and a last day", () => {
  const files = new Set(bridgeTestFiles());
  for (const [file, { reason, until }] of Object.entries(listedFailures())) {
    assert.ok(files.has(file), file);
    assert.ok(reason.trim().length >= 20, `${file}: a reason`);
    assert.match(until, /^\d{4}-\d{2}-\d{2}$/u, file);
    assert.ok(!Number.isNaN(Date.parse(`${until}T00:00:00Z`)), `${file}: ${until}`);
  }
});

test("a file is left out up to and with its last day, and runs again on the day after", () => {
  for (const [file, { until }] of Object.entries(listedFailures())) {
    const next = new Date(Date.parse(`${until}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    assert.ok(knownFailures(until).includes(file), `${file} on ${until}`);
    assert.ok(!knownFailures(next).includes(file), `${file} on ${next}`);
  }
  assert.deepEqual(knownFailures("9999-12-31"), []);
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
