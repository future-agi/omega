// A callback provider over HashiCorp Vault's KV version 2 read API. Run it with vault-output.ts,
// which starts a stand-in Vault on loopback.
import {
  createCallbackOmegaSecretProvider,
  evaluateOmegaSecretLeasePolicy,
  resolveOmegaSecretReference,
  type OmegaSecretResolutionEvidence
} from "@omega/core";

interface KvRead {
  readonly data: {
    readonly data: Record<string, string>;
    readonly metadata: { readonly version: number; readonly deletion_time: string };
  };
}

export function vaultKv(address: string, token: string, mount = "secret") {
  return createCallbackOmegaSecretProvider({
    id: "vault",
    kind: "http", // (1)
    async resolve({ name, path = name, version }) {
      const url = new URL(`/v1/${mount}/data/${path}`, address); // (2)
      if (version !== undefined) url.searchParams.set("version", version);
      const response = await fetch(url, {
        headers: { "x-vault-token": token },
        signal: AbortSignal.timeout(2_000) // (3)
      });
      if (response.status === 404) return undefined;
      if (response.status === 403) return { status: "denied" }; // (4)
      if (!response.ok) throw new Error(`Vault answered ${response.status}.`);
      const { data } = (await response.json()) as KvRead;
      const { version: current, deletion_time: deletes } = data.metadata;
      return {
        value: data.data[name], // (5)
        version: String(current), // (6)
        ...(deletes ? { expiresAt: deletes } : {}) // (7)
      };
    }
  });
}

export async function main(address = process.env.VAULT_ADDR ?? "http://127.0.0.1:8200") {
  const vault = vaultKv(address, process.env.VAULT_TOKEN ?? "");
  const lines: string[] = [];
  const evidence: OmegaSecretResolutionEvidence[] = [];
  for (const reference of [
    { name: "orders_token", path: "orders/api" },
    { name: "orders_token", path: "orders/api", version: "2" }, // (8)
    { name: "billing_token", path: "billing/api" },
    { name: "admin_token", path: "admin/api" },
    { name: "db_password", path: "orders/api" }
  ]) {
    const resolved = await resolveOmegaSecretReference(vault, reference);
    evidence.push(resolved.evidence);
    const { status, version, expiresAt } = resolved.evidence;
    const facts = `version ${version ?? "none"}, expires ${expiresAt ?? "never"}`;
    lines.push(`${reference.path} ${reference.name}: ${status}, ${facts}`);
  }
  const policy = evaluateOmegaSecretLeasePolicy(
    evidence.filter((each) => each.status === "resolved"),
    { providerKinds: ["http"], requireVersion: true, renewWithinMs: 6 * 60 * 60_000 }, // (9)
    { evaluatedAt: "2026-09-27T09:00:00.000Z" }
  );
  const warned = policy.findings.filter((finding) => finding.status === "warning");
  const why = warned.map((finding) => `${finding.name} ${finding.kind}`).join(", ");
  lines.push(`policy: ${policy.status} (${why})`);
  for (const line of lines) console.log(line);
  return { lines, evidence, policy };
}
