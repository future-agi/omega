// OmegaWorkflowRuntimeAdapterConfig defaults, and what readiness requires unless you say otherwise.
import {
  createOmegaWorkflowRuntimeAdapterManifest,
  createOmegaWorkflowRuntimeAdapterReadiness
} from "@omega/workflow-runtime-adapter";

export function main() {
  const config = { id: "nightly-dags", endpoint: "http://127.0.0.1:9/invoke" }; // (1)
  const manifest = createOmegaWorkflowRuntimeAdapterManifest(config);
  console.log(`kind ${manifest.kind}, family ${manifest.adapterFamily}`);
  console.log(`protocols ${manifest.runtimeProtocols.join(",")}`);
  console.log(`modalities ${manifest.modalities.join(",")}`);
  console.log(`capabilities ${manifest.capabilities.join(",")}`);
  console.log(`policy ${manifest.policyRefs.join(",")}; tags ${manifest.tags.join(",")}`);

  const webhookOnly = { ...config, runtimeProtocols: ["webhook" as const] };
  const checks = {
    "defaults": createOmegaWorkflowRuntimeAdapterReadiness(config), // (2)
    "rollback ref": createOmegaWorkflowRuntimeAdapterReadiness({
      ...webhookOnly,
      rollbackRef: "rollback:dags-2.8" // (3)
    }),
    "requires webhook": createOmegaWorkflowRuntimeAdapterReadiness(
      { ...webhookOnly, rollbackRef: "rollback:dags-2.8" },
      { requiredProtocols: ["webhook"] } // (4)
    )
  };
  for (const [label, readiness] of Object.entries(checks)) {
    const findings = readiness.findings.map((finding) => finding.kind).join(", ") || "none";
    console.log(`${label.padEnd(16)} ${readiness.status}; findings: ${findings}`);
  }
  return { manifest, checks };
}

if (process.argv[1] === import.meta.filename) main();
