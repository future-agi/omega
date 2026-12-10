// The incident desk: organs working with tools, memory, approvals and a handoff. The refused restart
// never runs, the unbacked claim is refuted, and the tool memory from the first incident reaches the
// second only through the shared RuntimeToolSkill.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolSkill } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./incident-desk-output.ts";
import { createDesk, main, type World } from "./incident-desk.ts";
import { DB_REFUSAL, FIXED, PREMATURE, incidentExchanges } from "./replies.ts";

delete process.env.OMEGA_LIVE_MODEL;

export const STORY = [
  "[inc-1] checkout p99 is 900 ms. route: triage -> fixer",
  '  read_metrics "metrics query timed out"',
  '  read_metrics "metrics query timed out"',
  '  read_metrics {"service":"checkout","window":"5m","p99Ms":900}',
  `  restart_service ${DB_REFUSAL}`,
  '  restart_service {"service":"checkout-cache","restarted":true}',
  `  answer: ${FIXED} (check: verified, p99 180 ms)`,
  "[inc-2] checkout p99 is 850 ms again. route: triage -> fixer",
  '  read_metrics {"service":"checkout","window":"5m","p99Ms":850}',
  '  restart_service {"service":"checkout-cache","restarted":true}',
  `  answer: ${FIXED} (check: verified, p99 180 ms)`,
  "inc-1 fixer requests: - | - | PRESSURE | TOOL-SKILL | TOOL-SKILL | " +
    "TOOL-SKILL ADVERSARIAL-VERIFY | TOOL-SKILL ADVERSARIAL-VERIFY",
  "inc-2 fixer requests: TOOL-SKILL | TOOL-SKILL | TOOL-SKILL"
];

const RUNBOOK = "Runbook, checkout: a p99 spike is usually a cold checkout-cache";

test("organs, tools, memory, approvals and a handoff on two incidents", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), STORY);
  const [first, second] = result;
  // Approvals: the database restart was refused before it ran; the model read why.
  assert.deepEqual(first!.world.restarted, ["checkout-cache"]);
  assert.equal(first!.result.toolResults[3]!.ok, false); // the organs see a failed call
  assert.deepEqual(first!.result.toolResults[3]!.metadata?.approval, {
    required: true,
    approved: false,
    reviewerId: "policy"
  });
  // Memory: both agents were shown the runbook from the shared store.
  for (const index of [0, 1, 8, 9]) assert.ok(requests[index]!.view.system.includes(RUNBOOK));
  // The completion check: the premature claim was refuted, never returned.
  assert.notEqual(first!.result.content, PREMATURE);
  const refuted = requests[6]!.view.messages.map((m) => m.text).join("\n");
  assert.ok(refuted.includes(PREMATURE) && refuted.includes("checkout p99 is still 900 ms."));
  // Tool memory: the second incident's first fixer request names the pitfall learned in the first.
  const firstFixerCall = [requests[9]!.view.system, ...requests[9]!.view.messages.map((m) => m.text)];
  const hint = /\[TOOL-SKILL\][^\n]*/.exec(firstFixerCall.join("\n"))?.[0] ?? "";
  assert.match(hint, /"read_metrics" tends to FAIL on args `\{"service":"checkout","window":"1h"\}`/);
  assert.deepEqual(second!.world.restarted, ["checkout-cache"]);
});

test("without the shared tool memory, the second incident starts with nothing learned", async () => {
  const world: World = { p99Ms: 850, restarted: [] };
  const memory = new InMemoryMemoryStore();
  const toolSkill = new RuntimeToolSkill();
  const { requests } = await withReplay({ exchanges: incidentExchanges().slice(8) }, () =>
    createDesk({ model: MODELS.openai, world, memory, toolSkill }).run(
      "triage",
      "checkout p99 is 850 ms again.",
      { workspaceId: "acme", maxHandoffs: 1 }
    )
  );
  const text = [requests[1]!.view.system, ...requests[1]!.view.messages.map((m) => m.text)];
  assert.ok(!text.some((line) => line.includes("[TOOL-SKILL]")));
});

test("the same desk runs on another vendor's wire format", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: incidentExchanges(MODELS.anthropic) }, () =>
    main(new InMemoryMemoryStore(), MODELS.anthropic)
  );
  assert.deepEqual(result.map((incident) => incident.result.content), [FIXED, FIXED]);
});
