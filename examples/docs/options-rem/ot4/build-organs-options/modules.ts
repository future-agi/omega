// BuildOrgansOptions: buildOrgans(options) turns a profile's module switches into the modules the
// runtime gets. Here: the skeptic verifier and web research, with a self-hosted search engine.
import {
  buildOrgans,
  leanProfile,
  type BuildOrgansOptions,
  type OrganToggles
} from "@omega/agent-harness";
import type { ModelProvider } from "@omega/core";

const organs: OrganToggles = {
  ...leanProfile().organs,
  adversarialVerify: { maxRetries: 1 },
  foraging: { maxForagesPerRun: 1, relevanceJudge: false }
};

export async function main(
  provider: ModelProvider,
  fetchImpl: NonNullable<BuildOrgansOptions["fetchImpl"]>
) {
  const wiring = buildOrgans({
    organs, // (1)
    provider, // (2)
    env: { OMEGA_SEARCH_PROVIDER: "searxng", SEARXNG_URL: "http://127.0.0.1:8888" }, // (3)
    fetchImpl, // (4)
    agentIds: { skeptic: "support-skeptic" } // (5)
  });
  const verify = wiring.adversarialVerify;
  const verdict = verify !== undefined && "verifier" in verify
    ? await verify.verifier.verify({ task: "Refund order A-100.", claimedSolution: "Refunded." })
    : undefined;
  const forage = await wiring.foraging?.forageIfNeeded({
    turn: 1,
    goal: "Answer a refund question.",
    fok: 0,
    query: "refund window for damaged items"
  });

  const executed: OrganToggles = {
    ...organs,
    adversarialVerify: { mode: "executed_spec", maxRetries: 1, isolationUnavailable: "block" }
  };
  const restate = (policy: "block" | "abstain") =>
    buildOrgans({ organs: executed, provider, executedVerificationIsolationPolicy: policy });
  const restated = restate("block");
  let refused = "";
  try {
    restate("abstain"); // (6)
  } catch (error) {
    refused = (error as Error).message;
  }
  return { modules: Object.keys(wiring), verdict, forage, restated, refused };
}
