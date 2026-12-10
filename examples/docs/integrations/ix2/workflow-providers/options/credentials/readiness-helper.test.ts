// Readiness helper options: with nothing stated no credential counts as resolved; stated refs make
// it ready; a required evidence ref that is not resolved only warns; a missing modality or
// capability blocks; a credential resolution wins over stated refs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStaticOmegaSecretProvider } from "@omega/core";
import { main } from "./readiness-helper.ts";

test("readiness helper options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const adapter = main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "nothing stated      blocked: missing_credential(critical), missing_secret(critical)",
    "refs stated         ready: no findings",
    "evidence required   review_required: missing_evidence(warning)",
    "evidence resolved   ready: no findings",
    "image required      blocked: missing_modality(critical)",
    "streaming required  blocked: missing_capability(critical)"
  ]);
  const empty = createStaticOmegaSecretProvider({ values: {} });
  const unresolved = await adapter.resolveCredentials(empty);
  const readiness = adapter.createReadiness({
    credentialResolution: unresolved,
    resolvedCredentialRefs: ["credential:engine-token"],
    resolvedSecretRefs: ["secret:workflow-runtime:ENGINE_TOKEN"]
  });
  assert.equal(readiness.status, "blocked", "the resolution, which resolved nothing, wins");
  assert.equal(adapter.createReadiness({ rollbackRef: "rollback:other" }).rollbackRef, "rollback:other");
  assert.equal(adapter.createReadiness({}).rollbackRef, "rollback:dags-2.8", "defaults to the config's");
});
