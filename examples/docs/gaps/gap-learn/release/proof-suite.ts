// Record the night: provider smoke checks gathered into one live proof suite. A required check that
// was skipped for a missing key lowers the suite to a warning; an optional one does not.
import { createOmegaLiveProofSuite, type OmegaLiveProofSuiteCheckInput } from "@omega/core";

type Check = OmegaLiveProofSuiteCheckInput;

export async function main() {
  const openai: Check = {
    id: "openai", kind: "model_provider_smoke", credentialRefs: ["OPENAI_API_KEY"], // (1)
    status: "passed"
  };
  const anthropic = (required: boolean): Check => ({
    id: "anthropic", kind: "model_provider_smoke", credentialRefs: ["ANTHROPIC_API_KEY"], required,
    skipReason: "ANTHROPIC_API_KEY is not set on this runner" // (2)
  });
  const nights: Record<string, Check[]> = {
    "one key missing": [openai, anthropic(true)],
    "missing, optional": [openai, anthropic(false)]
  };
  for (const [night, checks] of Object.entries(nights)) {
    const suite = createOmegaLiveProofSuite({ // (3)
      id: "providers-nightly", generatedAt: "2026-09-28T02:00:00.000Z", checks
    });
    const each = suite.checks.map((check) => `${check.id} ${check.status}`).join(", ");
    console.log(`${night.padEnd(18)} ${suite.status}: ${each}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
