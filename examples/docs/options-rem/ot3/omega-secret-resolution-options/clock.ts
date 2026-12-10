// OmegaSecretResolutionOptions and OmegaSecretLeasePolicyEvaluationOptions: the two times a lease
// policy compares, when a secret was resolved and when the policy is checked.
import {
  createStaticOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference
} from "@omega/core";

export async function main() {
  const secrets = createStaticOmegaSecretProvider({ values: { ORDERS_TOKEN: "tok" } });
  const resolvedAt = "2026-09-26T09:00:00.000Z";
  const orders = await resolveOmegaSecretReference(secrets, { name: "ORDERS_TOKEN" }, {
    resolvedAt // (1)
  });
  const billing = await resolveOmegaSecretReference(secrets, { name: "BILLING_TOKEN" }, {
    resolvedAt // (2)
  });
  const before = Date.now();
  const now = await resolveOmegaSecretReference(secrets, { name: "ORDERS_TOKEN" }); // (3)

  const lines = [
    `ORDERS_TOKEN resolvedAt ${orders.evidence.resolvedAt}`,
    `BILLING_TOKEN ${billing.evidence.status}, resolvedAt ${billing.evidence.resolvedAt ?? "none"}`,
    `no option: the time of the call ${Date.parse(now.evidence.resolvedAt ?? "") >= before}`
  ];
  const policy = { id: "orders", maxAgeMs: 5 * 60_000 };
  for (const evaluatedAt of ["2026-09-26T09:04:00.000Z", "2026-09-26T09:06:00.000Z"]) {
    const check = evaluateOmegaSecretLeasePolicy([orders.evidence], policy, { evaluatedAt }); // (4)
    const age = check.findings.find((finding) => finding.kind === "resolved_age");
    lines.push(`at ${evaluatedAt}: ${check.status}, age ${age?.ageMs} ms, id ${check.id}`); // (5)
  }
  const typo = evaluateOmegaSecretLeasePolicy([orders.evidence], policy, {
    evaluatedAt: "26/09/2026 09:04" // (6)
  });
  lines.push(`at "26/09/2026 09:04": ${typo.status}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
