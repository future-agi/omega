// What the built-in profiles and ablation ids switch on, measured by the modules they wire.
import assert from "node:assert/strict";
import { test } from "node:test";
import { alphaParityProfile, fullProfile, leanProfile, resolveProfile, societyProfile } from "@omega/agent-harness";
import { main } from "./profiles.ts";

const FULL = ["sideCalls", "contextManager", "curiosity", "toolSkill", "toolForge", "toolForgeEngine", "foraging", "pressure",
  "embodiment", "rotDetector", "adversarialVerify"];

test("each profile wires the modules its organs switch on", () => {
  const rows = Object.fromEntries(main().map((row) => [row.id, row]));
  assert.deepEqual(rows.full!.modules, FULL);
  assert.deepEqual(rows.lean!.modules, ["sideCalls"]);
  assert.deepEqual(rows.society!.modules, FULL);
  assert.deepEqual(rows["alpha-parity-v1"]!.modules, FULL.filter((m) => m !== "toolForge" && m !== "toolForgeEngine" && m !== "foraging"));
  // An ablation id turns off exactly the modules it names, and keeps the base profile's other settings.
  assert.deepEqual(rows["full~no-foraging~no-pressure"]!.modules, FULL.filter((m) => m !== "foraging" && m !== "pressure"));
  assert.deepEqual(
    Object.values(rows).map((row) => [row.id, row.turns, row.verifier, row.society]),
    [
      ["full", "10000 turns", "model_skeptic", "off"],
      ["lean", "1000 turns", "none", "off"],
      ["society", "10000 turns", "model_skeptic", "flat"],
      ["alpha-parity-v1", "no turn cap", "executed_spec", "off"],
      ["full~no-foraging~no-pressure", "10000 turns", "model_skeptic", "off"]
    ]
  );
});

test("the built-in profiles' other fields", () => {
  assert.deepEqual([fullProfile().toolConcurrency, leanProfile().toolConcurrency], [4, 4]);
  assert.deepEqual([fullProfile().webSearch, leanProfile().webSearch], [true, true]);
  assert.deepEqual(societyProfile().society, { maxConcurrentSubtasks: 3 });
  const alpha = alphaParityProfile();
  assert.equal(alpha.verificationMode, "executed-spec-audit");
  assert.ok((alpha.completionInstructions ?? "").startsWith("Before completing, derive verification cases"));
  assert.deepEqual(alpha.organs.adversarialVerify, { mode: "executed_spec", maxRetries: 3, onError: "block", isolationUnavailable: "block" });
  // Overrides replace whole fields: a governance override must carry every governance field.
  assert.deepEqual(leanProfile({ maxTurns: 8 }).maxTurns, 8);
  assert.equal(fullProfile({ id: "mine" }).id, "mine");
});

test("resolveProfile refuses an unknown base or module instead of running something else", () => {
  assert.throws(() => resolveProfile("fast"), /^Error: Unknown profile "fast" \(expected full \| lean \| society \| alpha-parity-v1 \| long-horizon-v1 \| long-horizon-v2 \| python-session-v1 \| python-session-v1-replace\)\.$/);
  assert.throws(() => resolveProfile("full~no-memory"), /Unknown ablatable organ "memory"/);
  assert.throws(() => resolveProfile("full~foraging"), /Bad profile suffix "~foraging" \(expected ~no-<organ>\)/);
  assert.equal(resolveProfile("lean~no-foraging").id, "lean~no-foraging");
});
