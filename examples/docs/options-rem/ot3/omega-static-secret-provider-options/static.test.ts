// OmegaStaticSecretProviderOptions: values are read by name at each resolve, and the id defaults to
// "static". An empty string is no secret: the provider and resolveOmegaSecretReference both report it
// missing, with no value.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCallbackOmegaSecretProvider,
  createStaticOmegaSecretProvider,
  resolveOmegaSecretReference
} from "@omega/core";
import { main } from "./static.ts";

test("names in values resolve; an absent name is missing; later changes to values are seen", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "ORDERS_TOKEN: resolved, value 8 chars",
    "BILLING_TOKEN: missing, value none",
    "SHIPPING_TOKEN: missing, value none",
    "SHIPPING_TOKEN after it is added: resolved, value 11 chars",
    "default id: static"
  ]);
});

test("an empty string is missing, from the provider and from resolveOmegaSecretReference", async () => {
  const secrets = createStaticOmegaSecretProvider({ values: { BILLING_TOKEN: "" } });
  const direct = await secrets.resolve({ name: "BILLING_TOKEN" });
  assert.equal(typeof direct === "object" ? direct.status : direct, "missing");
  const resolved = await resolveOmegaSecretReference(secrets, { name: "BILLING_TOKEN" });
  assert.equal(resolved.evidence.status, "missing");
  assert.equal("value" in resolved, false);
});

test("the provider's kind is static, and its id is what the evidence and a providerId check compare", async () => {
  const secrets = createStaticOmegaSecretProvider({ id: "fixture", values: { TOKEN: "t" } });
  assert.equal(secrets.kind, "static");
  const ok = await resolveOmegaSecretReference(secrets, { name: "TOKEN", providerId: "fixture" });
  assert.equal(ok.value, "t");
  assert.equal(ok.evidence.providerId, "fixture");
  const other = await resolveOmegaSecretReference(secrets, { name: "TOKEN", providerId: "static" });
  assert.equal(other.evidence.status, "invalid");
});

test("an empty string, bare or in an object, is missing; a throw is failed", async () => {
  const bare = createCallbackOmegaSecretProvider({ id: "vault", resolve: () => "" });
  assert.equal((await resolveOmegaSecretReference(bare, { name: "T" })).evidence.status, "missing");
  const boxed = createCallbackOmegaSecretProvider({ id: "vault", resolve: () => ({ value: "" }) });
  assert.equal((await resolveOmegaSecretReference(boxed, { name: "T" })).evidence.status, "missing");
  assert.equal(boxed.kind, "custom");
  const denied = createCallbackOmegaSecretProvider({ id: "vault", resolve: () => ({ status: "denied" }) });
  assert.equal((await resolveOmegaSecretReference(denied, { name: "T" })).evidence.status, "denied");
  const broken = createCallbackOmegaSecretProvider({
    id: "vault",
    resolve: () => {
      throw new Error("vault sealed");
    }
  });
  const failed = await resolveOmegaSecretReference(broken, { name: "T" });
  assert.equal(failed.evidence.status, "failed");
  assert.match(failed.evidence.summary, /vault sealed/);
  assert.equal("value" in failed, false);
});
