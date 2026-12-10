// OmegaHttpSecretProviderOptions: the HTTP provider posts each reference to your secret service,
// as JSON, and turns the answer into a status.
import { createHttpOmegaSecretProvider, resolveOmegaSecretReference } from "@omega/core";

export async function main(endpoint = process.env.SECRETS_URL ?? "http://127.0.0.1:8200/resolve") {
  const secrets = createHttpOmegaSecretProvider({
    id: "secrets-service", // (1)
    endpoint, // (2)
    headers: { authorization: `Bearer ${process.env.SECRETS_SERVICE_TOKEN ?? ""}` }, // (3)
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(1_000) }) // (4)
  });

  const lines: string[] = [];
  for (const reference of [
    { name: "ORDERS_TOKEN", namespace: "orders", metadata: { job: "nightly" } }, // (5)
    { name: "BILLING_TOKEN" }, // (6)
    { name: "ADMIN_TOKEN" },
    { name: "LEDGER_TOKEN" },
    { name: "PAUSED_TOKEN" }, // (7)
    { name: "SLOW_TOKEN" } // (8)
  ]) {
    const { value, evidence } = await resolveOmegaSecretReference(secrets, reference);
    const version = evidence.version === undefined ? "" : `, version ${evidence.version}`;
    const got = value === undefined ? "no value" : "a value";
    lines.push(`${reference.name}: ${evidence.status}${version}, ${got}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
