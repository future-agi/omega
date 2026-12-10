// RuntimeToolSkillOptions: minObservationsForHint sets how many outcomes a tool needs before recall
// speaks about it; cautionBelowMastery and confidenceAboveMastery set the success rates that give a
// caution or a note that the tool is reliable. A failure followed by a success with corrected
// arguments is distilled into a fix; injectedId names it, and injectedEmbedder embeds its scenario.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolSkill } from "@omega/core";
import { main } from "./tool-skill.ts";

test("thresholds decide when a hint appears and what it says", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(), [
    "failing, default:            - - caution",
    "minObservationsForHint 1:    caution caution caution",
    "cautionBelowMastery 0.1:     - - -",
    "working, default:            - - - -",
    "confidenceAboveMastery 0.8:  - - reliable reliable",
    `learned fix fix-1 (argument_prior): ARGUMENT PRIOR: When calling 'lookup_order' in scenario 'refund an order', the following args FAILED: {"id":"A-1042"} (reason: unknown argument id). The corrected args that SUCCEEDED: {"orderId":"A-1042"}.`
  ]);
});

test("a failure with no defect kind is distilled into a pitfall", () => {
  const skill = new RuntimeToolSkill({ minObservationsForHint: 1 });
  skill.observeToolOutcome({ toolName: "lookup_order", ok: false, argsKey: "id", turn: 1, args: { id: "A-1" } });
  skill.observeToolOutcome({ toolName: "lookup_order", ok: true, argsKey: "orderId", turn: 2, args: { orderId: "A-1" } });
  const fix = skill.recall({ candidateTools: ["lookup_order"], turn: 3 }).packet?.highlights[0];
  assert.equal(fix?.kind, "pitfall");
  assert.match(fix!.text, /In scenario 'using lookup_order'/, "no scenario: filed under a placeholder");
});

test("the injected embedder is the one used; injectedClock changes nothing", () => {
  const embedded: string[] = [];
  const run = (withClock: boolean) => {
    const skill = new RuntimeToolSkill({
      minObservationsForHint: 1,
      injectedId: () => "fix-1",
      injectedEmbedder: { embed: (text) => (embedded.push(text), [1, 0, 0]) },
      ...(withClock ? { injectedClock: () => 42 } : {})
    });
    skill.observeToolOutcome({ toolName: "lookup_order", ok: false, argsKey: "id", turn: 1, scenario: "refund an order" });
    skill.observeToolOutcome({ toolName: "lookup_order", ok: true, argsKey: "orderId", turn: 2, scenario: "refund an order" });
    return skill.recall({ candidateTools: ["lookup_order"], turn: 3 });
  };
  const plain = run(false);
  assert.ok(embedded.includes("refund an order"));
  assert.deepEqual(run(true), plain);
});
