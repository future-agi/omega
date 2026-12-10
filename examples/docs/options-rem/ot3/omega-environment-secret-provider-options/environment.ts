// OmegaEnvironmentSecretProviderOptions: an environment provider reads the variable `${prefix}${name}`
// from `env`, and names itself `id` in the evidence of every resolution.
import { createEnvironmentOmegaSecretProvider, resolveOmegaSecretReference } from "@omega/core";

export async function main() {
  const env = { OMEGA_SECRET_ORDERS_TOKEN: "tok-live-1", ORDERS_TOKEN: "tok-unprefixed" };
  const secrets = createEnvironmentOmegaSecretProvider({
    id: "orders-env", // (1)
    env, // (2)
    prefix: "OMEGA_SECRET_" // (3)
  });

  const lines: string[] = [];
  for (const reference of [
    { name: "ORDERS_TOKEN" }, // (4)
    { name: "BILLING_TOKEN" },
    { name: "ORDERS_TOKEN", providerId: "vault" } // (5)
  ]) {
    const { value, evidence } = await resolveOmegaSecretReference(secrets, reference);
    const read = evidence.metadata?.envName ?? "nothing";
    const returned = value === undefined ? "none" : "returned";
    const from = `from ${evidence.providerId}`;
    lines.push(`${reference.name}: ${evidence.status} ${from}, read ${read}, value ${returned}`);
  }
  const defaults = createEnvironmentOmegaSecretProvider(); // (6)
  lines.push(`defaults: id ${defaults.id}, kind ${defaults.kind}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
