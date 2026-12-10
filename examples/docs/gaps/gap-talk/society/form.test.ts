// Forming a society by bids: the model's best bid wins each role, an unparseable bid counts as an
// abstention, an optional role is filled by whoever bid, zero scores still fill a role (roster order
// breaks the tie, so one candidate can take two roles), and a required role with no bid blocks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./form-output.ts";
import { MODEL, responder } from "./form-replies.ts";
import { main } from "./form.ts";

export const EXPECTED = [
  "investigator: ana (88) profiles services",
  "fixer: raj (91) writes indexes",
  "scribe: ana (30) was on call",
  "bids: 5 of 6, status formed",
  "capability scorer: investigator=ana (0), fixer=ana (0)",
  "every bid abstains: blocked, provider_failure_for_required_role:investigator; " +
    "provider_failure_for_required_role:fixer"
];

test("the best model bid wins each role", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(requests.length, 6, "one model call per role and candidate");
  assert.match(lastUserText(requests[0]!.view), /^Goal: Make checkout fast again\nRole: investigator:/);
  const failed = result.byModel.plan.bids.filter((bid) => !bid.providerOk);
  assert.deepEqual(failed.map((bid) => `${bid.roleName}/${bid.candidateId}/${bid.fitScore}`), ["scribe/raj/-1"]);
  assert.equal(result.failing.plan.assignments.length, 0, "a blocked plan assigns nothing");
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
