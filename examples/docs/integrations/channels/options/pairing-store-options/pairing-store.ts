// PairingStoreOptions: persistence, now, ttlMs, salt and generate.
import { createPairingStore, type PairingPersistence, type PairingRecord } from "@omega/gateway";

export async function main() {
  let rows: readonly PairingRecord[] = [];
  const shared: PairingPersistence = { load: () => rows, save: (next) => { rows = next; } }; // (1)
  let clock = Date.parse("2026-09-25T09:00:00Z");
  const options = {
    persistence: shared,
    now: () => clock, // (2)
    ttlMs: 5 * 60_000, // (3)
    salt: "install-7f3a" // (4)
  };
  const issuer = createPairingStore({ ...options, generate: () => "K7PQ2M" }); // (5)
  const approver = createPairingStore(options);
  const stranger = { platform: "telegram", chatId: "5501", userId: "42", chatType: "dm" } as const;

  const { code, expiresAt } = issuer.issue(stranger);
  const stored = rows.map((row) => ({ codeHash: row.codeHash.length, expiresAt: row.expiresAt }));
  const claimedLowercase = approver.claim(" k7pq2m "); // (6)

  issuer.issue(stranger);
  clock += 5 * 60_000; // (7)
  const claimedLate = approver.claim(code);
  return { code, expiresAt, stored, claimedLowercase, claimedLate, rowsLeft: rows.length };
}

if (process.argv[1] === import.meta.filename) await main();
