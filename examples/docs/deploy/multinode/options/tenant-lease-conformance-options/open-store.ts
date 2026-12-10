// `runTenantLeaseConformance` drives twelve ownership cases through two handles that `openStore`
// opens on one control plane. Each handle must reach the same leases, as two servers would.
import { createTenantLeaseSqliteStore, runTenantLeaseConformance } from "@omega/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-conformance-"));
  const databasePath = join(dir, "leases.sqlite");
  try {
    const report = runTenantLeaseConformance({
      openStore: () => createTenantLeaseSqliteStore({ databasePath }), // (1)
      label: "sqlite:file", // (2)
      baseNowMs: Date.UTC(2026, 0, 1), // (3)
      ttlMs: 5_000 // (4)
    });
    const perHandle = runTenantLeaseConformance({
      openStore: () => createTenantLeaseSqliteStore({ databasePath: ":memory:" }) // (5)
    });
    for (const run of [report, perHandle]) {
      console.log(`${run.label}: ${run.passed}/${run.total} passed, multi-writer ${run.supportsMultiWriter}`);
    }
    const lease = createTenantLeaseSqliteStore({ databasePath });
    const left = lease.read("conformance-0-acquire-mints-positive-token");
    lease.close();
    console.log(`left in the file: ${left?.tenantId}, expires ${new Date(left?.expiresAtMs ?? 0).toISOString()}`);
    return { report, perHandle, left, databasePath };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
