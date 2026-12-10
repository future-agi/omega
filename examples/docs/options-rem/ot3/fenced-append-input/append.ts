// FencedAppendInput: `store.appendFenced(input)` adds an entry to the tenant's journal only while the
// owner and token are the store's current ones, checked in the same transaction as the write.
import { createTenantLeaseSqliteStore, TenantLeaseError } from "@omega/core";

export function main() {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const lines: string[] = [];
  const a = store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 1_000 })!;
  const write = (ownerId: string, token: number, nowMs: number, payload: unknown) => {
    try {
      const entry = store.appendFenced({ tenantId: "acme", ownerId, token, nowMs, payload }); // (1)
      lines.push(`t=${nowMs} ${ownerId} writes: seq ${entry.seq}`);
    } catch (error) {
      const { code, currentOwnerId, currentToken } = error as TenantLeaseError;
      const owner = currentOwnerId === undefined ? "" : `, owner ${currentOwnerId}/${currentToken}`;
      lines.push(`t=${nowMs} ${ownerId} writes: ${code}${owner}`);
    }
  };

  write("node-a", a.token, 100, { step: 1 }); // (2)
  write("node-a", a.token, 1_500, { step: 2, at: new Date(1_500) }); // (3)
  const b = store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 1_600, ttlMs: 1_000 })!;
  write("node-a", a.token, 1_700, { step: 3 }); // (4)
  write("node-b", b.token, 1_800, { step: 3 });
  write("node-b", b.token, 1_900, undefined); // (5)

  for (const { seq, ownerId, token, writtenAtMs, payload } of store.readFenced("acme")) {
    lines.push(`journal ${seq}: ${ownerId}#${token} t=${writtenAtMs} ${JSON.stringify(payload)}`);
  }
  store.close();
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
