// The conformance kit's options by their effect: the verdicts the page's "What happens" block prints,
// the redaction of listed secrets, a reproducible challenge, the smoke request's agent, the evidence
// ids, and the descriptor fields the adapter's kit fills in.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelProvider, ModelRequest } from "@omega/core";
import {
  createOmegaModelProviderAdapter,
  createOmegaModelProviderConformanceKitOptions,
  runOmegaModelProviderConformanceKit
} from "@omega/model-provider-adapter";
import { inHouseModel } from "../../in-house.ts";
import { answer, installStandIn, SERVICE, SERVICE_KEY } from "../../stand-in.ts";
import { main as evidence } from "./evidence.ts";
import { cases, main as whatHappens } from "./what-happens.ts";

test("the What happens block: one verdict per set of options", async () => {
  assert.equal(cases(SERVICE_KEY).length, 9);
  assert.deepEqual(await whatHappens(), [
    "live",
    "  passed, ready: true",
    "no options",
    "  warning, ready: false",
    "  model_provider_live_readiness: skipped",
    "requireLive",
    "  failed, ready: false",
    "  model_provider_live_readiness: failed",
    "requiredModalities: text, image",
    "  failed, ready: false",
    "  model_provider_required_modalities: failed",
    "challenge: false",
    "  warning, ready: false",
    "  model_provider_challenge_binding: warning",
    "prompt and expectedText",
    "  warning, ready: false",
    "  model_provider_challenge_binding: warning",
    "timeoutMs: 10, service answers in 50 ms",
    "  failed, ready: false",
    "  model_provider_smoke_receipt: failed",
    "  model_provider_challenge_binding: failed",
    "the key in metadata",
    "  passed, ready: true, key in evidence",
    "the key in metadata, redactionSecrets",
    "  failed, ready: false",
    "  no_secret_values: failed"
  ]);
});

test("redactionSecrets: a listed secret is replaced by [redacted] wherever it appears", async (t) => {
  const service = installStandIn();
  t.after(() => service.restore());
  const kit = await runOmegaModelProviderConformanceKit({
    provider: inHouseModel(SERVICE, SERVICE_KEY),
    live: true,
    metadata: { endpoint: `${SERVICE}?key=${SERVICE_KEY}` },
    redactionSecrets: [SERVICE_KEY]
  });
  assert.equal(kit.report.metadata?.endpoint, `${SERVICE}?key=[redacted]`);
  assert.equal(kit.releaseEvidence.score, 0, "a failed kit scores 0 in release evidence");
});

test("forbiddenSubstrings and redactionSecrets become one list; descriptor fields fill the evidence", () => {
  const provider = createOmegaModelProviderAdapter({
    id: "acme:assist-2",
    providerKind: "acme-complete",
    providerModel: "assist-2",
    credentialRef: "ACME_API_KEY",
    packageId: "@acme/omega-provider",
    adapterFamily: "acme",
    generate: async () => ({ content: "" })
  });
  const options = createOmegaModelProviderConformanceKitOptions({
    provider,
    forbiddenSubstrings: ["customer-42"],
    redactionSecrets: ["secret-1", "customer-42"]
  });
  assert.deepEqual(options.forbiddenSubstrings, ["customer-42", "secret-1"]);
  assert.equal(options.providerKind, "acme-complete");
  assert.equal(options.providerModel, "assist-2");
  assert.equal(options.credentialRef, "ACME_API_KEY");
  assert.equal(options.packageId, "@acme/omega-provider");
  assert.equal(options.adapterFamily, "acme");
  assert.equal(options.metadata?.conformanceKitSource, "@omega/model-provider-adapter");
});

test("evidence: a fixed nonce and time give the same challenge; the agent, ids and surface are used", async () => {
  const seen: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "in-house:support-7b",
    supports: ["text"],
    async generate(request) {
      seen.push(request);
      const last = request.messages.at(-1)!;
      return { content: answer(typeof last.content === "string" ? last.content : "") };
    }
  };
  const release = { commit: "4df4a946", builtAt: "2026-09-25T12:00:00.000Z" };
  const first = await evidence(provider, release);
  const second = await evidence(provider, release);
  assert.equal(first.ready, true);
  assert.equal(first.checkedAt, release.builtAt);
  assert.equal(first.report.smoke.challengeId, second.report.smoke.challengeId);
  assert.equal(seen[0]!.messages.at(-1)!.content, seen[1]!.messages.at(-1)!.content);
  assert.equal(seen[0]!.agent.id, "release-smoke");
  assert.equal(seen[0]!.temperature, 0, "the smoke call asks for temperature 0");
  assert.equal(first.releaseEvidence.id, "in-house-4df4a946");
  assert.equal(first.releaseEvidence.uri, "https://ci.example/runs/4df4a946");
  assert.equal(first.releaseEvidence.score, 1);
  assert.equal(first.proofReceipt.surface, "release-gate");
  assert.equal(first.proofReceipt.metadata?.commit, "4df4a946");
  assert.equal(first.report.smoke.receipt.metadata?.credentialRef, "IN_HOUSE_API_KEY");
});
