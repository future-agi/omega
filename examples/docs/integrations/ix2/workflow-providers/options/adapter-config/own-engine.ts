// OmegaWorkflowRuntimeAdapterConfig, its credentials, and the kit on a workflow engine that is not
// Omega: describe the engine, name its credentials, and run the same conformance kit against it.
import { createEnvironmentOmegaSecretProvider } from "@omega/core";
import {
  createOmegaWorkflowRuntimeProviderAdapter,
  runOmegaWorkflowRuntimeProviderConformanceKit
} from "@omega/workflow-runtime-adapter";

export async function main(baseUrl: string, env = process.env) {
  const provider = createOmegaWorkflowRuntimeProviderAdapter({
    id: "nightly-dags",
    name: "Nightly DAG runner",
    provider: "acme-scheduler", // (1)
    version: "2.9",
    endpoint: `${baseUrl}/invoke`,
    statusEndpoint: `${baseUrl}/status/{invocationId}`,
    runtimeProtocols: ["a2a", "webhook"], // (2)
    capabilities: ["workflow_run", "checkpoint", "trace_export", "eval_export", "rollback"],
    credentials: [
      { id: "engine-token", reference: { name: "ENGINE_TOKEN" } }, // (3)
      { id: "tenant", reference: { name: "ENGINE_TENANT" }, use: "header", headerName: "x-tenant" }
    ],
    evidenceRefs: ["eval:dag-smoke"],
    rollbackRef: "rollback:scheduler-2.8", // (4)
    tags: ["nightly"]
  });

  const kit = await runOmegaWorkflowRuntimeProviderConformanceKit({
    provider,
    secretProvider: createEnvironmentOmegaSecretProvider({ env }), // (5)
    dispatch: {
      objective: "Run the nightly DAG",
      expectedStatus: ["accepted", "running", "succeeded"] // (6)
    },
    poll: { expectedStatus: "succeeded" }
  });
  console.log(`kit: ${kit.status}, credentials ${kit.credentialStatus}`);
  for (const gate of kit.report.gates) console.log(`  ${gate.id.padEnd(24)} ${gate.status}`);
  return kit;
}
