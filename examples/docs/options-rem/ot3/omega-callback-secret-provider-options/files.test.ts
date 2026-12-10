// OmegaCallbackSecretProviderOptions: `id` names the provider in the evidence and is what a
// reference's providerId must match; `kind` defaults to custom and is what a lease policy's
// providerKinds compares; every result `resolve` can give becomes a status.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCallbackOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference
} from "@omega/core";
import { resolveOmegaWorkflowRuntimeAdapterCredentials } from "@omega/workflow-runtime-adapter";
import { mountSecrets, main as output } from "./files-output.ts";
import { main } from "./files.ts";

test("a file resolves, an absent file is missing, a refused name is invalid, a read error is failed", async (t) => {
  t.mock.method(console, "log", () => {});
  const mount = mountSecrets();
  t.after(mount.remove);
  assert.deepEqual(await main(mount.directory), [
    "provider mounted-files, kind custom",
    "ORDERS_TOKEN: resolved, 10 chars",
    "BILLING_TOKEN: missing, no value",
    "../ORDERS_TOKEN: invalid, no value",
    "CERTS: failed, no value"
  ]);
  assert.equal((await output()).length, 5, "the output script prints the same five lines");
});

test("the evidence names the provider's id and kind, keeps resolve's metadata, and never the value", async () => {
  const provider = createCallbackOmegaSecretProvider({
    id: "mounted-files",
    resolve: (reference) => (reference.name === "T" ? { value: "tok", metadata: { file: "T" } } : undefined)
  });
  const { value, evidence } = await resolveOmegaSecretReference(provider, { name: "T" });
  assert.equal(value, "tok");
  assert.equal(evidence.providerId, "mounted-files");
  assert.equal(evidence.providerKind, "custom");
  assert.deepEqual(evidence.metadata, { file: "T" });
  assert.equal(JSON.stringify(evidence).includes("tok"), false);
});

test("a reference for another provider id is invalid, and resolve is never called", async () => {
  let calls = 0;
  const provider = createCallbackOmegaSecretProvider({
    id: "mounted-files",
    resolve: () => {
      calls += 1;
      return "tok";
    }
  });
  const other = await resolveOmegaSecretReference(provider, { name: "T", providerId: "vault" });
  assert.equal(other.evidence.status, "invalid");
  assert.equal(calls, 0);
  const same = await resolveOmegaSecretReference(provider, { name: "T", providerId: "mounted-files" });
  assert.equal(same.value, "tok");
  assert.equal(calls, 1);
});

test("kind is what a lease policy's providerKinds compares", async () => {
  const at = { evaluatedAt: "2026-09-26T09:00:00.000Z" };
  const policy = { providerKinds: ["http" as const] };
  const custom = createCallbackOmegaSecretProvider({ id: "vault", resolve: () => "tok" });
  const http = createCallbackOmegaSecretProvider({ id: "vault", kind: "http", resolve: () => "tok" });
  const customEvidence = (await resolveOmegaSecretReference(custom, { name: "T" })).evidence;
  const httpEvidence = (await resolveOmegaSecretReference(http, { name: "T" })).evidence;
  assert.equal(customEvidence.providerKind, "custom");
  assert.equal(httpEvidence.providerKind, "http");
  assert.equal(evaluateOmegaSecretLeasePolicy([customEvidence], policy, at).status, "blocked");
  assert.equal(evaluateOmegaSecretLeasePolicy([httpEvidence], policy, at).status, "ready");
});

test("resolve's results: a string, an empty string, undefined, a status, version and expiresAt, a throw", async () => {
  const outcome = async (resolve: () => unknown) => {
    const provider = createCallbackOmegaSecretProvider({ id: "p", resolve: resolve as never });
    return resolveOmegaSecretReference(provider, { name: "T" });
  };
  assert.equal((await outcome(() => "tok")).evidence.status, "resolved");
  assert.equal((await outcome(() => "")).evidence.status, "missing");
  assert.equal((await outcome(() => undefined)).evidence.status, "missing");
  assert.equal((await outcome(() => ({ status: "denied" }))).evidence.status, "denied");
  assert.equal((await outcome(() => ({ value: "tok", status: "denied" }))).evidence.status, "resolved");
  assert.equal((await outcome(() => ({ value: "" }))).evidence.status, "missing", "an empty value is no secret");
  const summarised = await outcome(() => ({ status: "denied", summary: "Policy forbids this job." }));
  assert.equal(summarised.evidence.summary, "Policy forbids this job.");
  assert.equal((await outcome(async () => ({ value: "tok" }))).value, "tok", "resolve may be async");
  const leased = await outcome(() => ({ value: "tok", version: "4", expiresAt: "2026-09-26T10:00:00.000Z" }));
  assert.equal(leased.evidence.version, "4");
  assert.equal(leased.evidence.expiresAt, "2026-09-26T10:00:00.000Z");
  const thrown = await outcome(() => {
    throw new Error("vault sealed");
  });
  assert.equal(thrown.evidence.status, "failed");
  assert.match(thrown.evidence.summary, /vault sealed/);
});

test("fixed: a status of resolved with no value is missing, and a workflow runtime adapter is blocked", async () => {
  const provider = createCallbackOmegaSecretProvider({ id: "p", resolve: () => ({ status: "resolved" }) });
  const resolution = await resolveOmegaSecretReference(provider, { name: "T" });
  assert.equal(resolution.evidence.status, "missing");
  assert.equal("value" in resolution, false);
  const workflow = await resolveOmegaWorkflowRuntimeAdapterCredentials(
    { id: "engine", credentials: [{ id: "token", reference: { name: "T" } }] },
    provider
  );
  assert.equal(workflow.status, "blocked");
  assert.deepEqual(workflow.values, {});
});
