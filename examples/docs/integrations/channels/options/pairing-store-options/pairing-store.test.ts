import assert from "node:assert/strict";
import { test } from "node:test";
import { createPairingStore, generatePairingCode, type PairingRecord } from "@omega/gateway";
import { main } from "./pairing-store.ts";

test("two stores with the same persistence and salt share codes; the code itself is never stored", async () => {
  const { code, expiresAt, stored, claimedLowercase } = await main();
  assert.equal(code, "K7PQ2M");
  assert.equal(expiresAt, Date.parse("2026-09-25T09:05:00Z"));
  assert.deepEqual(stored, [{ codeHash: 64, expiresAt }], "only a SHA-256 hex digest is kept");
  assert.ok(claimedLowercase.ok, "claim trims and upper-cases what the owner types");
  if (claimedLowercase.ok) assert.equal(claimedLowercase.record.platformUserId, "42");
});

test("a code claimed at or after its expiry is refused, and the claim removes it anyway", async () => {
  const { claimedLate, rowsLeft } = await main();
  assert.deepEqual(claimedLate, { ok: false, reason: "expired" });
  assert.equal(rowsLeft, 0);
});

test("a store with another salt cannot claim the code", () => {
  let rows: readonly PairingRecord[] = [];
  const persistence = { load: () => rows, save: (next: readonly PairingRecord[]) => { rows = next; } };
  const { code } = createPairingStore({ persistence, salt: "a" }).issue({ platform: "slack", chatId: "D", userId: "U", chatType: "dm" });
  assert.deepEqual(createPairingStore({ persistence, salt: "b" }).claim(code), { ok: false, reason: "unknown" });
});

test("a generate that returns lower-case letters issues codes that can never be claimed", () => {
  const store = createPairingStore({ generate: () => "abc234" });
  const { code } = store.issue({ platform: "slack", chatId: "D", userId: "U", chatType: "dm" });
  assert.deepEqual(store.claim(code), { ok: false, reason: "unknown" });
});

test("ttlMs below one second is raised to one second; the default is 15 minutes", () => {
  const now = () => 1_000;
  const source = { platform: "slack", chatId: "D", userId: "U", chatType: "dm" } as const;
  assert.equal(createPairingStore({ now, ttlMs: 10 }).issue(source).expiresAt, 2_000);
  assert.equal(createPairingStore({ now }).issue(source).expiresAt, 1_000 + 15 * 60_000);
  assert.match(generatePairingCode(), /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
});
