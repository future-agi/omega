// OmegaWorkflowRuntimeAdapterCredentialResolutionOptions: resolvedAt stamps each secret's
// resolution, and evaluatedAt is when the lease policy judges it. With maxAgeMs, the same secret
// passes the day it is resolved and blocks two days later.
import { createStaticOmegaSecretProvider } from "@omega/core";
import { createOmegaWorkflowRuntimeProviderAdapter } from "@omega/workflow-runtime-adapter";

const DAY = 24 * 60 * 60 * 1000;

export async function main() {
  const adapter = createOmegaWorkflowRuntimeProviderAdapter({
    id: "nightly-dags",
    credentials: [{ id: "engine-token", reference: { name: "ENGINE_TOKEN" } }],
    credentialLeasePolicy: { maxAgeMs: DAY } // (1)
  });
  const secrets = createStaticOmegaSecretProvider({ values: { ENGINE_TOKEN: "t" } });
  for (const evaluatedAt of ["2026-09-25T18:00:00.000Z", "2026-09-27T09:00:00.000Z"]) {
    const resolution = await adapter.resolveCredentials(secrets, {
      resolvedAt: "2026-09-25T09:00:00.000Z", // (2)
      evaluatedAt // (3)
    });
    const [finding] = resolution.leaseEvaluation.findings.filter(({ kind }) => kind === "resolved_age");
    const hours = (finding?.ageMs ?? 0) / 3_600_000;
    console.log(`checked ${evaluatedAt}: ${resolution.status}, age ${hours} h, ${finding?.status}`);
  }
  return adapter;
}

if (process.argv[1] === import.meta.filename) await main();
