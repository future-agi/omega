// OmegaSecretResolutionOptions.resolvedAt and OmegaSecretLeasePolicyEvaluationOptions.evaluatedAt:
// resolvedAt is stamped on resolved evidence only, evaluatedAt is the "now" of every time rule, and
// neither is checked, so a time that does not parse fails the rules that read it.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCallbackOmegaSecretProvider,
  createStaticOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference
} from "@omega/core";
import { resolveOmegaWorkflowRuntimeAdapterCredentials } from "@omega/workflow-runtime-adapter";
import { main } from "./clock.ts";

test("resolvedAt pins the evidence's time; evaluatedAt decides the age, the status and the id", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "ORDERS_TOKEN resolvedAt 2026-09-26T09:00:00.000Z",
    "BILLING_TOKEN missing, resolvedAt none",
    "no option: the time of the call true",
    "at 2026-09-26T09:04:00.000Z: ready, age 240000 ms, id secret_lease_eval_orders_2026_09_26t09_04_00_000z",
    "at 2026-09-26T09:06:00.000Z: blocked, age 360000 ms, id secret_lease_eval_orders_2026_09_26t09_06_00_000z",
    'at "26/09/2026 09:04": blocked'
  ]);
});

test("evaluatedAt: omitted is the time of the call, and it is copied to the evaluation", async () => {
  const secrets = createStaticOmegaSecretProvider({ values: { T: "tok" } });
  const { evidence } = await resolveOmegaSecretReference(secrets, { name: "T" });
  const before = Date.now();
  const evaluation = evaluateOmegaSecretLeasePolicy([evidence], {});
  assert.ok(Date.parse(evaluation.evaluatedAt) >= before);
  const pinned = evaluateOmegaSecretLeasePolicy([evidence], {}, { evaluatedAt: "2026-09-26T09:04:00.000Z" });
  assert.equal(pinned.evaluatedAt, "2026-09-26T09:04:00.000Z");
});

test("a resolvedAt that does not parse is stored as given and fails maxAgeMs", async () => {
  const secrets = createStaticOmegaSecretProvider({ values: { T: "tok" } });
  const { evidence } = await resolveOmegaSecretReference(secrets, { name: "T" }, { resolvedAt: "yesterday" });
  assert.equal(evidence.resolvedAt, "yesterday");
  const check = evaluateOmegaSecretLeasePolicy([evidence], { maxAgeMs: 60_000 }, {
    evaluatedAt: "2026-09-26T09:00:00.000Z"
  });
  assert.equal(check.findings.find((finding) => finding.kind === "resolved_age")?.status, "failed");
  assert.equal(check.status, "blocked");
});

test("an evaluatedAt that does not parse fails the expiry check too", async () => {
  const provider = createCallbackOmegaSecretProvider({
    id: "vault",
    resolve: () => ({ value: "tok", expiresAt: "2026-09-26T10:00:00.000Z" })
  });
  const { evidence } = await resolveOmegaSecretReference(provider, { name: "T" });
  const check = evaluateOmegaSecretLeasePolicy([evidence], { requireExpiresAt: true }, { evaluatedAt: "soon" });
  assert.equal(check.findings.find((finding) => finding.kind === "expires_at")?.status, "failed");
});

test("a later resolvedAt than the real one hides the secret's age from maxAgeMs", async () => {
  const secrets = createStaticOmegaSecretProvider({ values: { T: "tok" } });
  const policy = { maxAgeMs: 60_000 };
  const at = { evaluatedAt: "2026-09-26T10:00:00.000Z" };
  const honest = await resolveOmegaSecretReference(secrets, { name: "T" }, { resolvedAt: "2026-09-26T09:00:00.000Z" });
  const restamped = await resolveOmegaSecretReference(secrets, { name: "T" }, { resolvedAt: at.evaluatedAt });
  assert.equal(evaluateOmegaSecretLeasePolicy([honest.evidence], policy, at).status, "blocked");
  assert.equal(evaluateOmegaSecretLeasePolicy([restamped.evidence], policy, at).status, "ready");
});

test("a workflow runtime adapter passes both times through to the resolution and the policy", async () => {
  const secrets = createStaticOmegaSecretProvider({ values: { ENGINE_TOKEN: "tok" } });
  const resolution = await resolveOmegaWorkflowRuntimeAdapterCredentials(
    {
      id: "engine",
      credentials: [{ id: "token", reference: { name: "ENGINE_TOKEN" } }],
      credentialLeasePolicy: { maxAgeMs: 5 * 60_000 }
    },
    secrets,
    { resolvedAt: "2026-09-26T09:00:00.000Z", evaluatedAt: "2026-09-26T09:06:00.000Z" }
  );
  assert.equal(resolution.records[0]!.evidence.resolvedAt, "2026-09-26T09:00:00.000Z");
  assert.equal(resolution.leaseEvaluation.evaluatedAt, "2026-09-26T09:06:00.000Z");
  assert.equal(resolution.status, "blocked", "six minutes old, against a five-minute maxAgeMs");
});
