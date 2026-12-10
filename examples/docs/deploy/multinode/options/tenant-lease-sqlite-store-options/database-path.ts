// `databasePath` decides who shares the leases: every handle on one file sees the same owners, and
// `":memory:"` is private to one handle. `timeoutMs` is how long a handle waits for a locked file.
import { createTenantLeaseSqliteStore } from "@omega/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-sqlite-"));
  const databasePath = join(dir, "leases.sqlite");
  const nodeA = createTenantLeaseSqliteStore({ databasePath }); // (1)
  const nodeB = createTenantLeaseSqliteStore({ databasePath, timeoutMs: 10_000 }); // (2)
  const privateA = createTenantLeaseSqliteStore({ databasePath: ":memory:" }); // (3)
  const privateB = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  try {
    const lease = { tenantId: "acme", nowMs: 0, ttlMs: 30_000 };
    nodeA.acquire({ ...lease, ownerId: "node-a" });
    privateA.acquire({ ...lease, ownerId: "node-a" });
    const shared = nodeB.acquire({ ...lease, ownerId: "node-b" }) ?? "refused";
    const separate = privateB.acquire({ ...lease, ownerId: "node-b" })?.ownerId ?? "refused";
    const multiWriter = [nodeA.supportsMultiWriter, privateA.supportsMultiWriter];
    console.log(`same file, node-b asks for acme: ${typeof shared === "string" ? shared : shared.ownerId}`);
    console.log(`":memory:", node-b asks for acme: ${separate}`);
    console.log(`multi-writer: file ${multiWriter[0]}, ":memory:" ${multiWriter[1]}`);
    return { shared, separate, multiWriter };
  } finally {
    for (const store of [nodeA, nodeB, privateA, privateB]) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
