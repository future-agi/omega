// The design-review room, keyless: a scripted model plays the chair and the reviewers through routed
// wire replay; the room, its floor, its speaker policy, its mailbox and its delivery log are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./design-review-output.ts";
import { MODEL, SAID, responder } from "./design-review-replies.ts";
import { main } from "./design-review.ts";

export const EXPECTED = [
  "lead: Move checkout to the payment provider's hosted page.",
  "chair picks architect; floor: architect, waiting: security",
  `architect: ${SAID.architect}`,
  "floor: security",
  `security: ${SAID.security}`,
  "security -> cost: cost is offline, the message waits in its mailbox",
  "cost joins and reads 1 mailbox message from security",
  "chair picks cost; floor: cost",
  `cost: ${SAID.cost}`,
  "delivery log:",
  "  d2  lead -> architect     delivered",
  "  d3  lead -> security      delivered",
  "  d5  architect -> lead     delivered",
  "  d6  architect -> security delivered",
  "  d8  security -> lead      delivered",
  "  d9  security -> architect delivered",
  "  d11 security -> cost      blocked (recipient_not_in_room)",
  "  d13 cost -> lead          delivered",
  "  d14 cost -> architect     delivered",
  "  d15 cost -> security      delivered"
];

test("the chair picks speakers, the floor queues, and the offline reviewer catches up", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(requests.length, 5, "two chair picks and three reviewer turns");

  const shown = (role: string) => requests.map((r) => r.view).find((v) => v.system.includes(role));
  assert.match(lastUserText(shown("security reviewer")!), new RegExp(`architect: ${SAID.architect.slice(0, 30)}`),
    "the security reviewer answered from the architect's delivered statement");
  const cost = lastUserText(shown("cost reviewer")!);
  assert.match(cost, /security \(to you\): The hosted page adds a 0\.4% fee/, "cost read the mailbox message");
  assert.match(cost, /lead: Move checkout/, "and the transcript it missed while offline");
  const chairTurns = requests.map((r) => r.view).filter((v) => v.system.startsWith("You chair"));
  assert.match(lastUserText(chairTurns[1]!), /One of: architect,cost/);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
