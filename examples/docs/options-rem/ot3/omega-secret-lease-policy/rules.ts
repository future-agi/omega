// OmegaSecretLeasePolicy: rules that resolved secrets must meet before a worker uses them.
// `evaluateOmegaSecretLeasePolicy(evidence, policy)` checks each secret's resolution evidence and
// returns `ready`, `review_required` (warnings only) or `blocked` (any failed rule).
import {
  createCallbackOmegaSecretProvider,
  createEnvironmentOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference,
  type OmegaSecretLeasePolicy
} from "@omega/core";

export async function main() {
  const resolvedAt = "2026-09-26T09:49:30.000Z";
  const vault = createCallbackOmegaSecretProvider({
    id: "vault",
    resolve: () => ({ value: "tok-v7", version: "7", expiresAt: "2026-09-26T10:00:00.000Z" })
  });
  const env = createEnvironmentOmegaSecretProvider({ env: { BILLING_TOKEN: "tok-env" } });
  const orders = await resolveOmegaSecretReference(vault, { name: "ORDERS_TOKEN" }, { resolvedAt });
  const billing = await resolveOmegaSecretReference(env, { name: "BILLING_TOKEN" }, { resolvedAt });

  const policy: OmegaSecretLeasePolicy = {
    id: "worker-secrets", // (1)
    providerIds: ["vault"], // (2)
    providerKinds: ["custom"],
    maxAgeMs: 60_000, // (3)
    requireVersion: true, // (4)
    requireExpiresAt: true, // (5)
    renewWithinMs: 15 * 60_000, // (6)
    metadata: { team: "orders" } // (7)
  };
  const at = { evaluatedAt: "2026-09-26T09:50:00.000Z" };
  const both = evaluateOmegaSecretLeasePolicy([orders.evidence, billing.evidence], policy, at);
  const vaultOnly = evaluateOmegaSecretLeasePolicy([orders.evidence], policy, at);
  const noRules = evaluateOmegaSecretLeasePolicy([billing.evidence], {}, at); // (8)

  const lines = both.findings.map(({ name, kind, status }) => `${name} ${kind}: ${status}`);
  lines.push(`both: ${both.status}; vault only: ${vaultOnly.status}`);
  lines.push(`no rules: ${noRules.status}, policy id ${noRules.policyId}`);
  for (const line of lines) console.log(line);
  return { lines, both, vaultOnly, noRules };
}

if (process.argv[1] === import.meta.filename) await main();
