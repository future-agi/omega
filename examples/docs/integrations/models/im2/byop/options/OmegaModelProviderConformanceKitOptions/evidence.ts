// The evidence options of the conformance kit, on integrations/models/bring-your-own-provider: a kit
// run a release pipeline can reproduce and file, with its release evidence and proof receipt named.
import type { ModelProvider } from "@omega/core";
import { runOmegaModelProviderConformanceKit } from "@omega/model-provider-adapter";

export async function main(provider: ModelProvider, release: { commit: string; builtAt: string }) {
  return runOmegaModelProviderConformanceKit({
    provider,
    live: true,
    generatedAt: release.builtAt, // (1)
    challengeNonce: release.commit, // (2)
    agent: { id: "release-smoke", name: "Smoke", instructions: "", model: provider.id }, // (3)
    credentialRef: "IN_HOUSE_API_KEY", // (4)
    releaseEvidence: {
      id: `in-house-${release.commit}`, // (5)
      uri: `https://ci.example/runs/${release.commit}`
    },
    proofReceipt: { surface: "release-gate", metadata: { commit: release.commit } } // (6)
  });
}
