// CreateOmegaRuntimeAdapterManifestInput and OmegaRuntimeAdapterCredentialBinding: how credential refs
// become headers. With refs alone, the first is a bearer token and each later one gets its own header;
// bindings choose the header and kind themselves.
import {
  createOmegaRuntimeAdapterManifest,
  createStaticOmegaSecretProvider,
  dispatchOmegaRuntimeAdapterBridge,
  type OmegaRuntimeAdapterInvocation
} from "@omega/core";

export async function main(baseUrl: string) {
  const credentialProvider = createStaticOmegaSecretProvider({
    values: { FLEET_TOKEN: "tok-1", TENANT_ID: "acme", BILLING_KEY: "key-9" } // (1)
  });
  const job = { operation: "agent_run" as const, objective: "Summarize", id: "job-1" };

  const byRefs = createOmegaRuntimeAdapterManifest({
    id: "by-refs",
    endpoint: `${baseUrl}/invoke`,
    requiredCredentialRefs: ["credential:fleet-token", "credential:tenant-id"] // (2)
  });
  const byBindings = createOmegaRuntimeAdapterManifest({
    id: "by-bindings",
    endpoint: `${baseUrl}/invoke`,
    credentialBindings: [
      { ref: "credential:billing-key", kind: "api_key", headerName: "X-Billing-Key" }, // (3)
      { ref: "credential:tenant-id", kind: "header", headerName: "x-tenant" },
      { ref: "credential:audit-token", required: false } // (4)
    ]
  });

  const outcomes: OmegaRuntimeAdapterInvocation[] = [];
  for (const manifest of [byRefs, byBindings]) {
    const { invocation, request } = await dispatchOmegaRuntimeAdapterBridge(manifest, job, {
      credentialProvider
    });
    const evidence = (request.credentials as { ref: string; status: string; headerName?: string }[])
      .map((item) => `${item.ref}=${item.status}${item.headerName ? ` (${item.headerName})` : ""}`);
    const required = manifest.requiredCredentialRefs.join(", ");
    console.log(`${manifest.id}: ${invocation.status}; required ${required}`);
    console.log(`  ${evidence.join("; ")}`);
    outcomes.push(invocation);
  }
  return { byRefs, byBindings, outcomes };
}
