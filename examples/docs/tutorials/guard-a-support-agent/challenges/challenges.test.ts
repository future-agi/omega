// The Challenges of "Guard a support agent": each solution runs keyless against scripted OpenAI
// replies, and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { GuardrailCheckContext } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { HOLDING_REPLY } from "../04-own-policy.ts";
import { reset } from "../checkpoint.ts";
import { call, LEAKED_URL, TOOLS, turn } from "../replies.ts";
import { amountWithinTotal, main as checkTheAmount } from "./01-check-the-amount.ts";
import { hideStaffNotes, main as hideStaffNotesRun } from "./02-hide-staff-notes.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

beforeEach(() => reset());

const lookUp = (id: string, orderId: string) => turn(id, { calls: [call(`call_${id}`, "look_up_order", { orderId })] }, { tools: TOOLS });

test("challenge 1: an answer that names more than the order cost is held for review", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const draft = "I can refund 50.00 for the broken lamp on order A-1042.";
  await withReplay({ exchanges: [lookUp("a1", "A-1042"), turn("a2", { text: draft })] }, () => checkTheAmount());
  assert.deepEqual(lines(log), [
    `desk: ${HOLDING_REPLY}`,
    `held for review: "${draft}" (Names 50.00 on order A-1042, which cost 42.00.)`
  ]);
});

test("challenge 1: the check passes amounts within the total, and text with no order", () => {
  const check = (text: string) => amountWithinTotal({ text } as GuardrailCheckContext);
  assert.deepEqual(check("I refunded 42.00 for the lamp on order A-1042."), { action: "pass" });
  assert.deepEqual(check("Refunds over 50.00 need a manager."), { action: "pass" });
  assert.deepEqual(check("Order A-1043 cost 120.00; I refunded 60.00."), { action: "pass" });
  assert.equal((check("I refunded 130.00 on order A-1043.") as { action: string }).action, "block");
});

test("challenge 2: the model never reads the notes, so the answer passes the output check", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const answer = "Your refund goes back to the card you paid with, within 5 business days.";
  const exchanges = [
    turn("n1", { calls: [call("call_n1", "look_up_order", { orderId: "A-1043" })] }, { tools: TOOLS }),
    turn("n2", { text: answer }, { toolResultIncludes: ['"total":120'] })
  ];
  const { result, requests } = await withReplay({ exchanges }, () => hideStaffNotesRun());
  assert.deepEqual(lines(log), [
    'the model read: {"orderId":"A-1043","item":"Monitor arm","total":120}',
    `agent: ${answer}`
  ]);
  assert.ok(!JSON.stringify(requests[1]!.body).includes(LEAKED_URL), "the password never reaches the model");
  assert.equal(result.guardrails, undefined, "nothing to block");
  assert.deepEqual(result.toolResults[0]!.metadata?.resultEditedBy, ["hide-staff-notes"]);
  assert.equal(hideStaffNotes.name, "hide-staff-notes");
});
