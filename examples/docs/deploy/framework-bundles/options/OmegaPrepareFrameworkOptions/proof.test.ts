// `proof` runs its eval suites on the app's agent (one model call per case here); `proofEvidence`
// names the release artifact made from the result, and `false` skips it. The model is a recorded
// OpenAI reply (wire replay): no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./proof.ts";

const answer = (id: string) =>
  replyExchange(MODELS.openai, { id, text: "Yes. Gifts can be returned within 30 days." }, {
    userIncludes: ["Can I return a gift?"]
  });

test("proof runs the eval on the model, and proofEvidence names the release artifact", async () => {
  const { result, requests } = await withReplay({ exchanges: [answer("01"), answer("02")] }, main);
  assert.equal(requests.length, 2, "one model call per proof run; the empty plan makes none");

  const { released, proofOnly, emptyPlan } = result;
  assert.equal(released.proof?.passed, true);
  assert.equal(released.proof?.summary.evalSuites, 1);
  assert.equal(released.proof?.summary.passedEvalCases, 1);
  assert.equal(released.proofEvidence?.proof.id, "support-desk-1.0.0");
  assert.equal(released.proofEvidence?.artifact.id, "app_proof_support-desk-1-0-0");
  assert.equal(released.proofEvidence?.artifact.uri, "releases/support-desk-1.0.0/proof.json");
  assert.equal(released.proofEvidence?.artifact.metadata?.approvedBy, "support-lead");

  assert.equal(proofOnly.proof?.passed, true);
  assert.equal(proofOnly.proofEvidence, undefined, "proofEvidence: false keeps the result, makes no artifact");

  assert.equal(emptyPlan, "OmegaApp.prove requires at least one eval suite, workflow eval suite, or simulation scenario.");
});
