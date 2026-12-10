// A lease store of your own is proved with the same suite. This one wraps the SQLite store, but
// writes in two steps: it reads the current token, then appends under it.
import {
  createTenantLeaseSqliteStore,
  runTenantLeaseConformance,
  type TenantLeaseStore
} from "@omega/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Every method delegates, except `appendFenced`, which never compares the caller's token. */
export function readThenWrite(store: TenantLeaseStore): TenantLeaseStore {
  return {
    kind: "read-then-write", // (1)
    supportsMultiWriter: store.supportsMultiWriter, // (2)
    acquire: (input) => store.acquire(input),
    renew: (input) => store.renew(input),
    release: (input) => store.release(input),
    read: (tenantId) => store.read(tenantId),
    readFenced: (tenantId, afterSeq) => store.readFenced(tenantId, afterSeq),
    close: () => store.close(),
    appendFenced(input) {
      const current = store.read(input.tenantId); // (3)
      const token = current?.token ?? input.token;
      return store.appendFenced({ ...input, ownerId: current?.ownerId ?? input.ownerId, token });
    }
  };
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-custom-"));
  try {
    const report = runTenantLeaseConformance({
      openStore: () => readThenWrite(createTenantLeaseSqliteStore({ databasePath: join(dir, "leases.sqlite") }))
    });
    const failed = report.cases.filter((result) => !result.passed);
    console.log(`${report.label}: ${report.passed}/${report.total} passed`);
    for (const result of failed) console.log(`  ${result.name}: ${result.detail}`);
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
