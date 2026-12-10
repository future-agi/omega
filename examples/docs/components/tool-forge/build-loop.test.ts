// runBuildLoop: one decision per need, from the library's coverage and learned success rates. The
// compose decision becomes a real tool that pipes one tool's output into the next.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createToolLibrary, runBuildLoop } from "@omega/core";
import { main } from "./build-loop.ts";

test("use, compose (and run the chain), improve, forge", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "fetch_log                  -> use",
    "fetch_log + count_errors   -> compose",
    '  composed_fetch_log+count_errors({ service: "checkout" }) = {"errors":2}',
    "page_oncall                -> improve",
    "open_incident              -> forge"
  ]);
});

test("every build decision is a proposal: nothing is applied or trusted", () => {
  const library = createToolLibrary([
    { id: "a", description: "a", capabilityTags: ["a"], primaryInputKey: "x", primaryOutputKey: "y" }
  ]);
  const forge = runBuildLoop({ description: "b", requiredCapabilityTags: ["b"] }, library);
  assert.equal(forge.action, "forge");
  if (forge.action === "forge") {
    assert.equal(forge.proposal.applied, false);
    assert.equal(forge.proposal.verified, false);
    assert.deepEqual(forge.proposal.requiredVerificationSteps, ["sandbox_execution", "skill_artifact_verification"]);
  }
  // A tool with no recorded outcomes is used, not improved: there is no evidence against it.
  assert.equal(runBuildLoop({ description: "a", requiredCapabilityTags: ["a"] }, library).action, "use");
});
