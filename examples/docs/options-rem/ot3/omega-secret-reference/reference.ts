// OmegaSecretReference: what each provider reads from a reference, and what reaches the evidence.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot3/omega-secret-reference/reference.ts
import {
  createCallbackOmegaSecretProvider,
  createEnvironmentOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference,
  type OmegaSecretProvider,
  type OmegaSecretReference
} from "@omega/core";

export async function main() {
  const reference: OmegaSecretReference = {
    name: "ORDERS_TOKEN", // (1)
    providerId: "vault", // (2)
    namespace: "orders", // (3)
    path: "kv/orders/api",
    metadata: { job: "nightly" } // (4)
  };
  const lines: string[] = [];
  const vault = createCallbackOmegaSecretProvider({
    id: "vault",
    resolve: (asked) => {
      lines.push(`vault was asked for ${JSON.stringify(asked)}`); // (5)
      return { value: "tok-orders", version: "7", metadata: { lease: "lease-7" } };
    }
  });
  const env = createEnvironmentOmegaSecretProvider({ env: { ORDERS_TOKEN: "tok-env" } });

  const show = async (label: string, provider: OmegaSecretProvider, ref: OmegaSecretReference) => {
    const { evidence } = await resolveOmegaSecretReference(provider, ref);
    const { status, namespace, path, version, metadata } = evidence;
    const meta = JSON.stringify(metadata ?? {});
    lines.push(`${label}: ${status}, ${namespace} ${path}, version ${version ?? "none"}, ${meta}`);
    return evidence;
  };
  await show("vault", vault, reference);
  await show("environment", env, reference); // (6)
  const { providerId: _vault, ...anyProvider } = reference;
  const pinned = await show("environment, version 3", env, { ...anyProvider, version: "3" }); // (7)
  const check = evaluateOmegaSecretLeasePolicy([pinned], { requireVersion: true });
  lines.push(`requireVersion on the environment's secret: ${check.status}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
