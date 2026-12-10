// SecretBrokerOptions and SecretGrant: a grant scoped to one workspace and one scoped to a label, a
// lifetime that runs out on the broker's clock, a revoke, a source that has no value, and a ledger
// that a second broker reads back.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretBroker } from "@omega/core";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-secrets-"));
  let clock = Date.parse("2026-09-27T09:00:00Z");
  let next = 0;
  const options = {
    source: { get: (key: string) => (key === "EMPTY_KEY" ? undefined : `value-of-${key}`) }, // (1)
    ledgerPath: join(dir, "grants.jsonl"), // (2)
    clock: () => clock, // (3)
    idFactory: () => `grant-${++next}`
  };
  try {
    const broker = createSecretBroker(options);
    const ciLabel = { kind: "label", label: "ci" } as const;
    const wsOne = { kind: "workspace", workspaceId: "ws-1" } as const;
    broker.grant({ key: "NPM_TOKEN", scope: wsOne, reason: "publish" });
    const ci = broker.grant({ key: "CI_TOKEN", scope: ciLabel, reason: "ci", ttlMs: 60_000 });
    broker.grant({ key: "EMPTY_KEY", scope: ciLabel, reason: "missing in the vault" });
    const keys = ["NPM_TOKEN", "CI_TOKEN", "EMPTY_KEY", "DB_URL"];
    const first = await broker.resolveInjection({ id: "ws-1", label: "ci" }, keys); // (4)
    const wsTwo = { id: "ws-2", label: "ci" };
    const other = await broker.resolveInjection(wsTwo, ["NPM_TOKEN", "CI_TOKEN"]);
    clock += 61_000; // (5)
    const expired = await broker.resolveInjection(wsTwo, ["CI_TOKEN"]);
    broker.revoke("grant-1");
    const revoked = await broker.resolveInjection({ id: "ws-1" }, ["NPM_TOKEN"]);

    const reopened = createSecretBroker(options); // (6)
    const ledger = await readFile(options.ledgerPath, "utf8");
    return {
      first,
      other,
      expired,
      revoked,
      ciGrant: ci,
      grantsAfterReopen: reopened.listGrants().map((g) => g.key),
      auditAfterReopen: reopened.audit().length,
      ledgerHasValues: ledger.includes("value-of-")
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const r = await main();
  const denied = (d: readonly { key: string; reason: string }[]) => d.map((x) => `${x.key} ${x.reason}`).join(", ");
  console.log(`ws-1 gets ${Object.keys(r.first.env).join(", ")}; refused ${denied(r.first.denied)}`);
  console.log(`ws-2 gets ${Object.keys(r.other.env).join(", ")}; refused ${denied(r.other.denied)}`);
  console.log(`after 61 s: ${denied(r.expired.denied)}; after revoke: ${denied(r.revoked.denied)}`);
  console.log(`reopened: grants ${r.grantsAfterReopen.join(", ")}, ${r.auditAfterReopen} audit entries`);
  console.log(`secret values in the ledger file: ${r.ledgerHasValues}`);
}
