import assert from "node:assert/strict";
import test from "node:test";
import {
  assertReleaseConfiguration,
  assertRequiredModelPolicy,
  RELEASE_EFFORT,
  RELEASE_MODEL,
  REQUIRED_EFFORT_ENV,
  REQUIRED_MODEL_ENV,
} from "./release-model-policy.mjs";

test("release configuration stays pinned to gpt-5.6-terra xhigh and rejects argument overrides", () => {
  assert.equal(RELEASE_MODEL, "gpt-5.6-terra");
  assert.equal(RELEASE_EFFORT, "xhigh");
  assert.deepEqual(assertReleaseConfiguration(RELEASE_MODEL, RELEASE_EFFORT), {
    model: RELEASE_MODEL,
    effort: RELEASE_EFFORT,
  });
  assert.deepEqual(assertReleaseConfiguration(RELEASE_MODEL, RELEASE_EFFORT, [`--model=${RELEASE_MODEL}`]), {
    model: RELEASE_MODEL,
    effort: RELEASE_EFFORT,
  });
  assert.throws(() => assertReleaseConfiguration("gpt-5.5", RELEASE_EFFORT), /requires model gpt-5\.6-terra/u);
  assert.throws(() => assertReleaseConfiguration(RELEASE_MODEL, "high"), /requires effort xhigh/u);
  assert.throws(
    () => assertReleaseConfiguration(RELEASE_MODEL, RELEASE_EFFORT, ["--model", "gpt-5.6"]),
    /override release model/u,
  );
});

test("required policy fails closed on missing, conflicting, or duplicate model selection", () => {
  const env = {
    [REQUIRED_MODEL_ENV]: RELEASE_MODEL,
    [REQUIRED_EFFORT_ENV]: RELEASE_EFFORT,
    TUI_SIM_EFFORT: RELEASE_EFFORT,
  };
  assert.deepEqual(assertRequiredModelPolicy(["--model", RELEASE_MODEL], env), {
    enforced: true,
    model: RELEASE_MODEL,
    effort: RELEASE_EFFORT,
  });
  assert.throws(() => assertRequiredModelPolicy([], env), /received none/u);
  assert.throws(() => assertRequiredModelPolicy(["--model=gpt-5.5"], env), /requires explicit --model gpt-5\.6-terra/u);
  assert.throws(
    () => assertRequiredModelPolicy(["--model", RELEASE_MODEL, `--model=${RELEASE_MODEL}`], env),
    /exactly one model/u,
  );
  assert.throws(
    () => assertRequiredModelPolicy(["--model", RELEASE_MODEL], { ...env, TUI_SIM_EFFORT: "high" }),
    /requires TUI_SIM_EFFORT=xhigh/u,
  );
});

test("control harnesses remain model-agnostic when no release policy is requested", () => {
  assert.deepEqual(assertRequiredModelPolicy([], {}), { enforced: false });
});
