// OmegaRuntimeAdapterReadinessOptions: what `check` compares. Required lists default from the kind;
// credentials, secrets and evidence count only when you say they resolved.
import { createOmegaRuntimeAdapterManifest, createOmegaRuntimeAdapterReadiness } from "@omega/core";

export async function main() {
  const manifest = createOmegaRuntimeAdapterManifest({
    id: "incident-summarizer",
    kind: "agent_runtime",
    runtimeProtocols: ["webhook"],
    capabilities: ["agent_run", "trace_export"],
    requiredCredentialRefs: ["credential:summarizer-token"]
  });
  const base = {
    requiredProtocols: ["webhook" as const], // (2)
    resolvedCredentialRefs: ["credential:summarizer-token"] // (3)
  };
  const cases = {
    "defaults": {}, // (1)
    "webhook, credential resolved": base,
    "evidence not resolved": { ...base, requiredEvidenceRefs: ["eval:smoke"] }, // (4)
    "evidence resolved": {
      ...base,
      requiredEvidenceRefs: ["eval:smoke"],
      resolvedEvidenceRefs: ["eval:smoke"]
    },
    "rollback required": {
      ...base,
      requiredCapabilities: ["agent_run" as const, "rollback" as const] // (5)
    }
  };
  for (const [label, options] of Object.entries(cases)) {
    const readiness = createOmegaRuntimeAdapterReadiness(manifest, {
      checkedAt: "2026-09-25T09:00:00.000Z",
      ...options
    });
    const kinds = readiness.findings.map((finding) => `${finding.kind}(${finding.severity})`);
    console.log(`${label.padEnd(28)} ${readiness.status}: ${kinds.join(", ") || "no findings"}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
