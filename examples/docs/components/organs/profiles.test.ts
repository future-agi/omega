// A profile builds a known set of organs; the full profile's verifier makes one more model call on
// the same provider; ablation ids and posture requests resolve exactly as named, and typos throw.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSurfaceOrganPosture, runAgent } from "@omega/core";
import { leanProfile, resolveProfile } from "@omega/agent-harness";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./profiles-output.ts";
import { main, organsFor } from "./profiles.ts";
import { PROFILES as RECORDED, SSO_ANSWER as ANSWER } from "./replies.ts";

delete process.env.OMEGA_LIVE_MODEL;

test("each profile builds its organs, and the full set checks the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await output();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "lean: sideCalls",
    "alpha-parity-v1: adversarialVerify, contextManager, curiosity, embodiment, pressure, " +
      "rotDetector, sideCalls, toolSkill",
    "full: adversarialVerify, contextManager, curiosity, embodiment, foraging, pressure, " +
      "rotDetector, sideCalls, toolForge, toolForgeEngine, toolSkill",
    "full~no-foraging~no-toolForgeEngine: adversarialVerify, contextManager, curiosity, " +
      "embodiment, pressure, rotDetector, sideCalls, toolSkill",
    `answer: ${ANSWER} (check: verified)`,
    "posture: lean, decided by flag"
  ]);
  // The verifier's one extra call went through the same provider as the agent.
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.view.model, requests[0]!.view.model);
});

test("the example runs on its default model id", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, () => main());
  assert.equal(result.result.content, ANSWER);
});

test("the lean profile adds nothing: one model call, no check", async () => {
  const { result, requests } = await withReplay({ exchanges: [RECORDED[0]!] }, () =>
    runAgent(
      { name: "Support", instructions: "Answer in one sentence.", model: MODELS.openai },
      "Which plan includes SSO?",
      { ...organsFor(leanProfile(), MODELS.openai) }
    )
  );
  assert.equal(requests.length, 1);
  assert.equal(result.metadata?.adversarialVerification, undefined);
});

test("ablation ids resolve one organ off at a time, and a typo throws", () => {
  assert.equal(resolveProfile("full~no-pressure").organs.pressure, false);
  assert.equal(resolveProfile("full~no-pressure").organs.curiosity !== false, true);
  assert.throws(() => resolveProfile("full~no-pressur"), /Unknown ablatable organ "pressur"/);
});

test("posture: a flag beats the environment, which beats the surface default", () => {
  const base = { surfaceDefault: "flagship" as const, surfaceDefaultReason: "default" };
  assert.equal(resolveSurfaceOrganPosture({ ...base, args: ["--lean"] }).source, "flag");
  const fromEnv = resolveSurfaceOrganPosture({ ...base, env: { OMEGA_AGENT_LOOP_ORGANS: "off" } });
  assert.deepEqual([fromEnv.posture, fromEnv.source], ["lean", "env"]);
  const none = resolveSurfaceOrganPosture({ ...base, env: { OMEGA_AGENT_LOOP_ORGANS: "" } });
  assert.deepEqual([none.posture, none.source], ["flagship", "surface-default"]);
  assert.throws(
    () => resolveSurfaceOrganPosture({ ...base, env: { OMEGA_AGENT_LOOP_ORGANS: "maybe" } }),
    /not a recognized organ posture/
  );
});
