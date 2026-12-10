import { describe, expect, it } from "vitest";
import {
  createOmegaEvidenceProofReceipt,
  createOmegaLiveProofSuite,
  omegaLiveProofSuiteToJson,
  summarizeOmegaLiveProofSuite
} from "./index.js";

describe("Omega live proof suite", () => {
  it("aggregates live receipts and env-gated skipped checks into one proof receipt", () => {
    const receipt = createOmegaEvidenceProofReceipt({
      generatedAt: "2026-05-31T17:00:00.000Z",
      surface: "model-provider-smoke",
      subject: {
        kind: "model_provider_smoke",
        id: "gateway.smoke",
        ref: "proof:model-smoke"
      },
      checks: [{
        id: "model_provider_generate_completed",
        status: "passed",
        assertions: ["Provider returned from generate()."]
      }],
      metadata: {
        credentialRef: "OPENAI_API_KEY"
      }
    });

    const suite = createOmegaLiveProofSuite({
      id: "release-live-proof",
      generatedAt: "2026-05-31T17:01:00.000Z",
      checks: [
        {
          id: "openai-mini",
          kind: "model_provider_smoke",
          label: "OpenAI-compatible route",
          credentialRefs: ["OPENAI_API_KEY"],
          receipt
        },
        {
          id: "runtime-peer",
          kind: "runtime_adapter_conformance",
          label: "Runtime peer",
          credentialRefs: ["RUNTIME_PEER_TOKEN"],
          status: "skipped",
          skipReason: "Missing credential env RUNTIME_PEER_TOKEN."
        }
      ]
    });

    expect(suite).toMatchObject({
      protocol: "omega-live-proof-suite/v0",
      id: "release-live-proof",
      status: "warning",
      receipt: {
        protocol: "omega-evidence-proof/v0",
        status: "warning",
        surface: "live-proof-suite",
        subject: {
          kind: "live_proof_suite",
          id: "release-live-proof"
        },
        metrics: expect.objectContaining({
          checks: 2,
          liveReceipts: 1,
          skippedRequiredChecks: 1,
          credentialRefs: ["OPENAI_API_KEY", "RUNTIME_PEER_TOKEN"]
        })
      }
    });
    expect(summarizeOmegaLiveProofSuite(suite)).toMatchObject({
      status: "warning",
      ready: true,
      passedChecks: 1,
      skippedRequiredChecks: 1
    });
    expect(omegaLiveProofSuiteToJson(suite)).toMatchObject({
      receipt: expect.objectContaining({ status: "warning" }),
      summary: expect.objectContaining({ skippedChecks: 1 })
    });
  });
});
