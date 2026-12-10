// The Vault tab of OmegaCallbackSecretProviderOptions: a `resolve` that reads Vault's KV v2 API maps
// the reference's path and version onto the request, the answer's version and deletion time onto the
// evidence, and 404 / 403 / other errors onto missing / denied / failed; `kind: "http"` is what a
// policy's providerKinds compares.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateOmegaSecretLeasePolicy, resolveOmegaSecretReference } from "@omega/core";
import { main as output } from "./vault-output.ts";
import { STAND_IN_VAULT_TOKEN, startStandInVault } from "./vault-stand-in.ts";
import { vaultKv } from "./vault.ts";

test("the output script: versions, a deletion time as expiresAt, denied, missing, and a renewal warning", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, received, policy } = await output();
  assert.deepEqual(lines, [
    "orders/api orders_token: resolved, version 3, expires never",
    "orders/api orders_token: resolved, version 2, expires never",
    "billing/api billing_token: resolved, version 1, expires 2026-09-27T12:00:00.000Z",
    "admin/api admin_token: denied, version none, expires never",
    "orders/api db_password: missing, version 3, expires never",
    "policy: review_required (billing_token renewal_window)"
  ]);
  assert.deepEqual(
    received.map((request) => `${request.url} ${request.status}`),
    [
      "/v1/secret/data/orders/api 200",
      "/v1/secret/data/orders/api?version=2 200",
      "/v1/secret/data/billing/api 200",
      "/v1/secret/data/admin/api 403",
      "/v1/secret/data/orders/api 200"
    ]
  );
  assert.ok(received.every((request) => request.headers["x-vault-token"] === STAND_IN_VAULT_TOKEN));
  const expiry = policy.findings.find((finding) => finding.name === "billing_token" && finding.kind === "expires_at");
  assert.equal(expiry?.status, "passed");
});

test("the values reach the caller and never the evidence", async (t) => {
  const vault = await startStandInVault();
  t.after(vault.stop);
  const provider = vaultKv(vault.url, STAND_IN_VAULT_TOKEN);
  const current = await resolveOmegaSecretReference(provider, { name: "orders_token", path: "orders/api" });
  const older = await resolveOmegaSecretReference(provider, { name: "orders_token", path: "orders/api", version: "1" });
  assert.equal(current.value, "tok-orders-v3");
  assert.equal(older.value, "tok-orders-v1");
  assert.equal(JSON.stringify([current.evidence, older.evidence]).includes("tok-"), false);
  assert.equal(current.evidence.path, "orders/api", "the reference's path is copied to the evidence");
});

test("a path defaults to the name; a wrong token is denied; a 500 is failed with the thrown message", async (t) => {
  const vault = await startStandInVault();
  t.after(vault.stop);
  const provider = vaultKv(vault.url, STAND_IN_VAULT_TOKEN);
  await resolveOmegaSecretReference(provider, { name: "orders/api" });
  assert.equal(vault.received.at(-1)?.url, "/v1/secret/data/orders/api");
  const denied = await resolveOmegaSecretReference(vaultKv(vault.url, "wrong"), { name: "orders_token", path: "orders/api" });
  assert.equal(denied.evidence.status, "denied");
  const broken = await resolveOmegaSecretReference(provider, { name: "x", path: "broken/api" });
  assert.equal(broken.evidence.status, "failed");
  assert.match(broken.evidence.summary, /Vault answered 500\./);
  const absent = await resolveOmegaSecretReference(provider, { name: "orders_token", path: "orders/api", version: "9" });
  assert.equal(absent.evidence.status, "missing");
});

test("kind http passes providerKinds [http] and fails [custom]; requireVersion passes on Vault's version", async (t) => {
  const vault = await startStandInVault();
  t.after(vault.stop);
  const { evidence } = await resolveOmegaSecretReference(vaultKv(vault.url, STAND_IN_VAULT_TOKEN), {
    name: "orders_token",
    path: "orders/api"
  });
  assert.equal(evidence.providerKind, "http");
  assert.equal(evaluateOmegaSecretLeasePolicy([evidence], { providerKinds: ["http"], requireVersion: true }).status, "ready");
  assert.equal(evaluateOmegaSecretLeasePolicy([evidence], { providerKinds: ["custom"] }).status, "blocked");
  const expiring = await resolveOmegaSecretReference(vaultKv(vault.url, STAND_IN_VAULT_TOKEN), {
    name: "billing_token",
    path: "billing/api"
  });
  const after = evaluateOmegaSecretLeasePolicy([expiring.evidence], { requireExpiresAt: true }, {
    evaluatedAt: "2026-09-27T12:30:00.000Z"
  });
  assert.equal(after.status, "blocked", "once the deletion time has passed, the expiry check fails");
});
