// The conformance kit against the local provider passes every core case, and against a provider
// that forwards the host environment it names exactly the two environment cases that break.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CORE_CONFORMANCE_CASES } from "@omega/core";
import { main } from "./conformance.ts";
import { main as leaky } from "./leaky-provider.ts";

test("the local provider passes every core conformance case", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await main();
  assert.equal(report.cases.length, CORE_CONFORMANCE_CASES.length);
  assert.equal(report.failed, 0);
  assert.equal(report.kind, "local");
  assert.ok(!report.cases.some((c) => c.name === "network-none-blocks-outbound"), "the network case is opt-in");
  assert.equal(log.mock.calls.at(-1)!.arguments[0], `local (local): ${CORE_CONFORMANCE_CASES.length} passed, 0 failed`);
});

test("a provider that forwards the host environment fails the two environment cases", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await leaky();
  assert.deepEqual(
    report.cases.filter((c) => !c.ok).map((c) => c.name),
    ["env-allowlist-non-allowlisted-absent", "env-passthrough-named-only"]
  );
  assert.match(report.cases.find((c) => !c.ok)!.detail, /leaked into the sandbox/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "FAIL  env-allowlist-non-allowlisted-absent",
    "FAIL  env-passthrough-named-only",
    "wrapped (forwarding-everything): 8 passed, 2 failed"
  ]);
});
