// OmegaWorkflowRuntimeAdapterReadinessHelperOptions: what a workflow adapter's readiness requires
// beyond its declarations, and which credentials, secrets and evidence you state are resolved.
import { createOmegaWorkflowRuntimeProviderAdapter } from "@omega/workflow-runtime-adapter";

export function main() {
  const adapter = createOmegaWorkflowRuntimeProviderAdapter({
    id: "nightly-dags",
    credentials: [{ id: "engine-token", reference: { name: "ENGINE_TOKEN" } }],
    evidenceRefs: ["eval:dag-smoke"],
    rollbackRef: "rollback:dags-2.8"
  });
  const stated = {
    resolvedCredentialRefs: ["credential:engine-token"], // (1)
    resolvedSecretRefs: ["secret:workflow-runtime:ENGINE_TOKEN"]
  };
  const cases = {
    "nothing stated": {}, // (2)
    "refs stated": stated,
    "evidence required": { ...stated, requiredEvidenceRefs: ["eval:load-test"] }, // (3)
    "evidence resolved": {
      ...stated,
      requiredEvidenceRefs: ["eval:load-test"],
      resolvedEvidenceRefs: ["eval:load-test"]
    },
    "image required": { ...stated, requiredModalities: ["text" as const, "image" as const] }, // (4)
    "streaming required": {
      ...stated,
      requiredCapabilities: ["workflow_run" as const, "streaming" as const] // (5)
    }
  };
  for (const [label, options] of Object.entries(cases)) {
    const readiness = adapter.createReadiness({ checkedAt: "2026-09-25T09:00:00.000Z", ...options });
    const kinds = readiness.findings.map((finding) => `${finding.kind}(${finding.severity})`);
    console.log(`${label.padEnd(19)} ${readiness.status}: ${kinds.join(", ") || "no findings"}`);
  }
  return adapter;
}

if (process.argv[1] === import.meta.filename) main();
