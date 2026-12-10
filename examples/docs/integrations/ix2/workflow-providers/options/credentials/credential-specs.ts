// OmegaWorkflowRuntimeAdapterCredentialSpec and credentialLeasePolicy: how each credential is named,
// sent and resolved, and how a missing or unversioned secret changes the adapter's readiness.
import { createStaticOmegaSecretProvider } from "@omega/core";
import { createOmegaWorkflowRuntimeProviderAdapter } from "@omega/workflow-runtime-adapter";

export async function main() {
  const credentials = [
    { id: "engine-token", reference: { name: "ENGINE_TOKEN" } }, // (1)
    {
      id: "billing",
      reference: { name: "BILLING_KEY", namespace: "acme" },
      use: "api_key", // (2)
      ref: "credential:acme-billing",
      secretRef: "secret:vault:acme/billing"
    },
    {
      id: "region",
      reference: { name: "ENGINE_REGION" },
      use: "header",
      headerName: "x-region",
      required: false // (3)
    }
  ] as const;
  const plain = createOmegaWorkflowRuntimeProviderAdapter({ id: "nightly-dags", credentials });
  for (const { ref, kind, headerName } of plain.manifest.credentialBindings ?? []) {
    console.log(`${ref} -> ${kind}${headerName ? ` ${headerName}` : ""}`);
  }
  console.log(`required secrets: ${plain.manifest.requiredSecretRefs.join(", ")}`);

  const values = { ENGINE_TOKEN: "t", BILLING_KEY: "k" };
  const secrets = createStaticOmegaSecretProvider({ values });
  const resolved = await plain.resolveCredentials(secrets); // (4)
  const valueIds = Object.keys(resolved.values).join(", ");
  console.log(`resolution: ${resolved.status}, values for ${valueIds}`);
  const readiness = plain.createReadiness({
    credentialResolution: resolved, // (5)
    requiredProtocols: ["webhook"],
    rollbackRef: "rollback:dags-2.8"
  });
  console.log(`readiness: ${readiness.status}`);

  const strict = createOmegaWorkflowRuntimeProviderAdapter({
    id: "nightly-dags",
    credentials,
    credentialLeasePolicy: { requireVersion: true } // (6)
  });
  console.log(`with requireVersion: ${(await strict.resolveCredentials(secrets)).status}`);
  return { plain, resolved, readiness };
}

if (process.argv[1] === import.meta.filename) await main();
