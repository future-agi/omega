// OrganToggles: each benchmark-agent module is `false` (absent) or on, with its own knobs. Here
// the lean profile gets one module back at a time, and `buildOrgans` shows what the runtime gets.
import { buildOrgans, leanProfile, type OrganToggles } from "@omega/agent-harness";
import { EchoModelProvider } from "@omega/core";

const lean = leanProfile().organs;
const wire = (organs: Partial<OrganToggles>) =>
  buildOrgans({ organs: { ...lean, ...organs }, provider: new EchoModelProvider() });

export function main() {
  const skeptic = wire({ adversarialVerify: { maxRetries: 2, onError: "accept" } }); // (1)
  const executed = wire({
    adversarialVerify: {
      mode: "executed_spec", // (2)
      maxRetries: 3,
      onError: "block",
      isolationUnavailable: "abstain"
    }
  });
  const monitor = wire({
    contextManager: {
      metacognition: false, // (3)
      engageMinTokens: 8_000,
      windowMax: 64_000,
      admitToolResults: true
    }
  });
  const forge = wire({ toolForgeHints: true, toolForgeEngine: { maxForgesPerRun: 1 } }); // (4)
  return { skeptic, executed, monitor, forge };
}
