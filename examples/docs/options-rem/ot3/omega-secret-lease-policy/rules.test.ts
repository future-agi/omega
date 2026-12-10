// OmegaSecretLeasePolicy: each rule's finding, how findings set the status, and the edge cases of the
// time rules (no expiry, an expired lease, a missing resolvedAt, a renewal window without requireExpiresAt).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEnvironmentOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference,
  type OmegaSecretResolutionEvidence
} from "@omega/core";
import { resolveOmegaWorkflowRuntimeAdapterCredentials } from "@omega/workflow-runtime-adapter";
import { main } from "./rules.ts";

test("each rule adds a finding; a failure blocks, a renewal warning asks for review", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, both, vaultOnly, noRules } = await main();
  assert.deepEqual(lines, [
    "ORDERS_TOKEN resolution_status: passed",
    "ORDERS_TOKEN provider_id: passed",
    "ORDERS_TOKEN provider_kind: passed",
    "ORDERS_TOKEN resolved_age: passed",
    "ORDERS_TOKEN version: passed",
    "ORDERS_TOKEN expires_at: passed",
    "ORDERS_TOKEN renewal_window: warning",
    "BILLING_TOKEN resolution_status: passed",
    "BILLING_TOKEN provider_id: failed",
    "BILLING_TOKEN provider_kind: failed",
    "BILLING_TOKEN resolved_age: passed",
    "BILLING_TOKEN version: failed",
    "BILLING_TOKEN expires_at: failed",
    "both: blocked; vault only: review_required",
    "no rules: ready, policy id secret-lease-policy"
  ]);
  assert.equal(both.policyId, "worker-secrets");
  assert.deepEqual(both.metadata, { team: "orders" });
  assert.equal(both.failed, 4);
  assert.equal(vaultOnly.warnings, 1);
  const age = both.findings.find((finding) => finding.kind === "resolved_age")!;
  assert.equal(age.ageMs, 30_000);
  assert.equal(age.thresholdMs, 60_000);
  assert.equal(noRules.findings.length, 1, "with no rules only the resolution status is checked");
});

const evidence = (extra: Partial<OmegaSecretResolutionEvidence>): OmegaSecretResolutionEvidence => ({
  providerId: "vault",
  providerKind: "custom",
  name: "TOKEN",
  status: "resolved",
  resolvedAt: "2026-09-26T09:00:00.000Z",
  latencyMs: 1,
  summary: "resolved",
  ...extra
});
const at = { evaluatedAt: "2026-09-26T09:00:00.000Z" };

test("renewWithinMs alone: no expiresAt is not_applicable; an expired lease fails with no renewal finding", () => {
  const none = evaluateOmegaSecretLeasePolicy([evidence({})], { renewWithinMs: 60_000 }, at);
  assert.equal(none.status, "ready");
  assert.equal(none.findings.find((finding) => finding.kind === "expires_at")?.status, "not_applicable");
  const expired = evaluateOmegaSecretLeasePolicy([evidence({ expiresAt: "2026-09-26T08:59:59.000Z" })], { renewWithinMs: 60_000 }, at);
  assert.equal(expired.status, "blocked");
  assert.equal(expired.findings.some((finding) => finding.kind === "renewal_window"), false);
});

test("maxAgeMs fails a secret with no resolvedAt; an unresolved secret fails every policy; empty lists check nothing", () => {
  const unaged = evaluateOmegaSecretLeasePolicy([evidence({ resolvedAt: undefined })], { maxAgeMs: 1 }, at);
  assert.equal(unaged.findings.find((finding) => finding.kind === "resolved_age")?.status, "failed");
  const missing = evaluateOmegaSecretLeasePolicy([evidence({ status: "missing" })], {}, at);
  assert.equal(missing.status, "blocked");
  const emptyLists = evaluateOmegaSecretLeasePolicy([evidence({})], { providerIds: [], providerKinds: [] }, at);
  assert.equal(emptyLists.findings.length, 1);
  assert.equal(evaluateOmegaSecretLeasePolicy([], { requireVersion: true }, at).status, "ready");
});

test("requireVersion: an environment secret passes only when its reference names a version", async () => {
  const env = createEnvironmentOmegaSecretProvider({ env: { TOKEN: "t" } });
  const plain = await resolveOmegaSecretReference(env, { name: "TOKEN" });
  const pinned = await resolveOmegaSecretReference(env, { name: "TOKEN", version: "3" });
  assert.equal(evaluateOmegaSecretLeasePolicy([plain.evidence], { requireVersion: true }, at).status, "blocked");
  assert.equal(evaluateOmegaSecretLeasePolicy([pinned.evidence], { requireVersion: true }, at).status, "ready");
});

test("a workflow runtime adapter grades its credentials blocked by the policy, and still returns the values", async () => {
  const provider = createEnvironmentOmegaSecretProvider({ env: { ENGINE_TOKEN: "tok" } });
  const resolution = await resolveOmegaWorkflowRuntimeAdapterCredentials(
    {
      id: "engine",
      credentials: [{ id: "token", reference: { name: "ENGINE_TOKEN" } }],
      credentialLeasePolicy: { requireVersion: true, metadata: { team: "orders" } }
    },
    provider,
    { evaluatedAt: "2026-09-26T09:00:00.000Z" }
  );
  assert.equal(resolution.status, "blocked");
  assert.equal(resolution.leaseEvaluation.status, "blocked");
  assert.equal(resolution.values.token, "tok", "the value comes back even when blocked");
  assert.equal(resolution.leaseEvaluation.metadata?.team, "orders");
  assert.equal(resolution.leaseEvaluation.metadata?.adapterId, "engine", "the adapter adds its own metadata");
});

test("fixed: an empty variable never reaches a workflow runtime adapter as a credential: it is blocked", async () => {
  const provider = createEnvironmentOmegaSecretProvider({ env: { ENGINE_TOKEN: "" } });
  const resolution = await resolveOmegaWorkflowRuntimeAdapterCredentials(
    { id: "engine", credentials: [{ id: "token", reference: { name: "ENGINE_TOKEN" } }] },
    provider
  );
  assert.equal(resolution.status, "blocked");
  assert.equal("token" in resolution.values, false);
});
