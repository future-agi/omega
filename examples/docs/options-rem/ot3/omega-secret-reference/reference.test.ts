// OmegaSecretReference: `name` is all the environment and static providers read; `providerId` must
// match the provider's id or nothing is asked; `namespace`, `path` and `version` reach the evidence
// (the provider's version wins); `metadata` reaches a callback and the HTTP body, never the evidence.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCallbackOmegaSecretProvider,
  createEnvironmentOmegaSecretProvider,
  createHttpOmegaSecretProvider,
  createStaticOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference,
  type OmegaSecretReference
} from "@omega/core";
import { main } from "./reference.ts";

const full: OmegaSecretReference = {
  name: "ORDERS_TOKEN",
  namespace: "orders",
  path: "kv/orders/api",
  version: "3",
  metadata: { job: "nightly" }
};

test("the example: the callback gets every field, the evidence keeps namespace, path and a version", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'vault was asked for {"name":"ORDERS_TOKEN","providerId":"vault","namespace":"orders","path":"kv/orders/api","metadata":{"job":"nightly"}}',
    'vault: resolved, orders kv/orders/api, version 7, {"lease":"lease-7"}',
    "environment: invalid, orders kv/orders/api, version none, {}",
    'environment, version 3: resolved, orders kv/orders/api, version 3, {"envName":"ORDERS_TOKEN"}',
    "requireVersion on the environment's secret: ready"
  ]);
});

test("the environment and static providers read the name alone: namespace, path and version change nothing", async () => {
  const env = createEnvironmentOmegaSecretProvider({ env: { ORDERS_TOKEN: "tok-env" } });
  const fixed = createStaticOmegaSecretProvider({ values: { ORDERS_TOKEN: "tok-static" } });
  for (const [provider, expected] of [[env, "tok-env"], [fixed, "tok-static"]] as const) {
    assert.equal((await resolveOmegaSecretReference(provider, { name: "ORDERS_TOKEN" })).value, expected);
    assert.equal((await resolveOmegaSecretReference(provider, full)).value, expected);
    const other = { ...full, namespace: "billing", path: "kv/billing", version: "99" };
    assert.equal((await resolveOmegaSecretReference(provider, other)).value, expected);
  }
});

test("providerId: a match asks the provider, a mismatch is invalid and asks nothing, none asks any provider", async () => {
  let calls = 0;
  const vault = createCallbackOmegaSecretProvider({ id: "vault", resolve: () => ((calls += 1), "tok") });
  assert.equal((await resolveOmegaSecretReference(vault, { name: "T", providerId: "vault" })).evidence.status, "resolved");
  assert.equal((await resolveOmegaSecretReference(vault, { name: "T" })).evidence.status, "resolved");
  assert.equal(calls, 2);
  const mismatch = await resolveOmegaSecretReference(vault, { name: "T", providerId: "environment" });
  assert.equal(mismatch.evidence.status, "invalid");
  assert.equal(mismatch.value, undefined);
  assert.equal(calls, 2, "the provider is not asked");
  assert.match(mismatch.evidence.summary, /requires provider environment, but provider vault was configured/);
});

test("the evidence copies namespace and path, takes the provider's version before the reference's, and never the reference's metadata", async () => {
  const withVersion = createCallbackOmegaSecretProvider({ id: "v", resolve: () => ({ value: "x", version: "7" }) });
  const noVersion = createCallbackOmegaSecretProvider({ id: "v", resolve: () => ({ value: "x" }) });
  const a = (await resolveOmegaSecretReference(withVersion, full)).evidence;
  const b = (await resolveOmegaSecretReference(noVersion, full)).evidence;
  assert.equal(a.namespace, "orders");
  assert.equal(a.path, "kv/orders/api");
  assert.equal(a.version, "7", "the provider's version wins");
  assert.equal(b.version, "3", "else the reference's");
  assert.equal(a.metadata, undefined, "the reference's metadata is not copied");
  assert.equal(b.metadata, undefined);
  const missing = (await resolveOmegaSecretReference(createCallbackOmegaSecretProvider({ id: "v", resolve: () => undefined }), full)).evidence;
  assert.equal(missing.status, "missing");
  assert.equal(missing.version, "3", "an unresolved secret still carries the reference's version");
});

test("a reference-named version satisfies requireVersion even from a provider with no versions", async () => {
  const env = createEnvironmentOmegaSecretProvider({ env: { ORDERS_TOKEN: "tok" } });
  const bare = (await resolveOmegaSecretReference(env, { name: "ORDERS_TOKEN" })).evidence;
  const named = (await resolveOmegaSecretReference(env, { name: "ORDERS_TOKEN", version: "3" })).evidence;
  assert.equal(evaluateOmegaSecretLeasePolicy([bare], { requireVersion: true }).status, "blocked");
  assert.equal(evaluateOmegaSecretLeasePolicy([named], { requireVersion: true }).status, "ready");
});

test("the HTTP provider posts every field but providerId, metadata included", async () => {
  const bodies: unknown[] = [];
  const http = createHttpOmegaSecretProvider({
    id: "svc",
    endpoint: "http://127.0.0.1:1/resolve",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ value: "tok" }), { status: 200 });
    }
  });
  const { evidence } = await resolveOmegaSecretReference(http, { ...full, providerId: "svc" });
  assert.deepEqual(bodies, [{ name: "ORDERS_TOKEN", namespace: "orders", version: "3", path: "kv/orders/api", metadata: { job: "nightly" } }]);
  assert.equal(evidence.metadata, undefined, "the evidence has no metadata of the reference");
});

test("lease-policy findings carry the reference's namespace and version", async () => {
  const vault = createCallbackOmegaSecretProvider({ id: "vault", resolve: () => "tok" });
  const { evidence } = await resolveOmegaSecretReference(vault, full);
  const [finding] = evaluateOmegaSecretLeasePolicy([evidence], {}).findings;
  assert.equal(finding?.namespace, "orders");
  assert.equal(finding?.version, "3");
  assert.equal(finding?.name, "ORDERS_TOKEN");
});

test("the runtime adapter bridge derives a reference from a binding's ref and records it whole", async () => {
  const { createOmegaRuntimeAdapterManifest, dispatchOmegaRuntimeAdapterBridge } = await import("@omega/core");
  const asked: OmegaSecretReference[] = [];
  const credentialProvider = createCallbackOmegaSecretProvider({
    id: "vault",
    resolve: (reference) => (asked.push(reference), "s3cr3t-value")
  });
  const manifest = createOmegaRuntimeAdapterManifest({
    id: "orders-runtime",
    endpoint: "http://127.0.0.1:1/invoke",
    credentialBindings: [
      { ref: "orders:api-token" },
      { ref: "orders:billing", secretRef: { name: "BILLING", metadata: { team: "billing" } } }
    ]
  });
  const sent: string[] = [];
  await dispatchOmegaRuntimeAdapterBridge(manifest, { operation: "agent_run", objective: "x" }, {
    credentialProvider,
    fetch: async (_url, init) => {
      sent.push(String(init?.body));
      return new Response(JSON.stringify({ status: "accepted" }), { status: 200 });
    }
  });
  assert.deepEqual(asked[0], { name: "API_TOKEN", namespace: "orders", path: "orders:api-token", metadata: { ref: "orders:api-token" } });
  assert.deepEqual(asked[1], { name: "BILLING", metadata: { team: "billing" } });
  const body = JSON.parse(sent[0]!) as { credentials: { secretRef?: OmegaSecretReference }[] };
  const recorded = body.credentials.map((each) => each.secretRef);
  assert.deepEqual(recorded[1], { name: "BILLING", metadata: { team: "billing" } }, "the runtime receives the whole reference");
  assert.equal(sent[0]!.includes("s3cr3t"), false, "and not the value");
});
