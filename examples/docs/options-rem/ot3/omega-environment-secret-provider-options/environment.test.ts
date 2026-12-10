// OmegaEnvironmentSecretProviderOptions: the prefix picks the variable, env replaces process.env, and
// the evidence never carries the value. An empty variable is no secret: the provider and
// resolveOmegaSecretReference both report it missing, with no value.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnvironmentOmegaSecretProvider, resolveOmegaSecretReference } from "@omega/core";
import { main } from "./environment.ts";

test("prefix + name is the variable; another provider id is refused before the lookup", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "ORDERS_TOKEN: resolved from orders-env, read OMEGA_SECRET_ORDERS_TOKEN, value returned",
    "BILLING_TOKEN: missing from orders-env, read OMEGA_SECRET_BILLING_TOKEN, value none",
    "ORDERS_TOKEN: invalid from orders-env, read nothing, value none",
    "defaults: id environment, kind environment"
  ]);
});

test("the value is the prefixed variable's and never in the evidence; an empty variable is missing", async () => {
  const env = { OMEGA_SECRET_ORDERS_TOKEN: "tok-live-1", ORDERS_TOKEN: "tok-unprefixed", EMPTY_TOKEN: "" };
  const prefixed = createEnvironmentOmegaSecretProvider({ env, prefix: "OMEGA_SECRET_" });
  const hit = await resolveOmegaSecretReference(prefixed, { name: "ORDERS_TOKEN" });
  assert.equal(hit.value, "tok-live-1");
  assert.equal(JSON.stringify(hit.evidence).includes("tok-live-1"), false);
  const bare = createEnvironmentOmegaSecretProvider({ env });
  assert.equal((await resolveOmegaSecretReference(bare, { name: "ORDERS_TOKEN" })).value, "tok-unprefixed");
  const direct = await bare.resolve({ name: "EMPTY_TOKEN" });
  assert.equal(typeof direct === "object" ? direct.status : direct, "missing");
  const empty = await resolveOmegaSecretReference(bare, { name: "EMPTY_TOKEN" });
  assert.equal(empty.evidence.status, "missing");
  assert.equal("value" in empty, false);
});

test("without env, the provider reads process.env when it resolves, not when it is made", async (t) => {
  const provider = createEnvironmentOmegaSecretProvider({ prefix: "OT3_DOCS_" });
  const before = await resolveOmegaSecretReference(provider, { name: "PROBE" });
  assert.equal(before.evidence.status, "missing");
  process.env.OT3_DOCS_PROBE = "set-later";
  t.after(() => delete process.env.OT3_DOCS_PROBE);
  assert.equal((await resolveOmegaSecretReference(provider, { name: "PROBE" })).value, "set-later");
});
