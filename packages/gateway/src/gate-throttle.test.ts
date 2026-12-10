import { describe, expect, it } from "vitest";
import { createPairingGate } from "./gate.js";
import { createGatewayIdentityStore } from "./identity-store.js";
import { createPairingStore, type PairingPersistence, type PairingRecord } from "./pairing.js";
import type { MessageSource } from "./types.js";

function countingPersistence(): PairingPersistence & { saves: number } {
  let rows: readonly PairingRecord[] = [];
  const p = { saves: 0, load: () => rows, save: (r: readonly PairingRecord[]) => { rows = r; p.saves += 1; } };
  return p;
}

const stranger: MessageSource = { platform: "telegram", chatId: "c1", userId: "u1", chatType: "dm" };

describe("pairing gate: one code per stranger, then silence", () => {
  it("repeats the same unexpired code without rewriting the store, and goes silent after maxChallenges", async () => {
    let t = 1_000;
    let n = 0;
    const persistence = countingPersistence();
    const pairing = createPairingStore({ persistence, salt: "s", now: () => t, generate: () => `CODE${(n += 1)}` });
    const gate = createPairingGate({ identity: createGatewayIdentityStore(), pairing, maxChallenges: 2, now: () => t });

    const first = await gate(stranger);
    const second = await gate(stranger);
    expect(first).toMatchObject({ kind: "challenge" });
    expect(second).toEqual(first);
    expect(first.kind === "challenge" && first.reply).toContain("CODE1");
    expect(persistence.saves).toBe(1);

    // Third message while the code is live: silent deny, no new code, no write.
    expect(await gate(stranger)).toEqual({ kind: "deny" });
    expect(persistence.saves).toBe(1);

    // Once the code expires, the stranger gets a fresh code again.
    t += 16 * 60 * 1000;
    const fresh = await gate(stranger);
    expect(fresh.kind === "challenge" && fresh.reply).toContain("CODE2");
  });

  it("issues a fresh code after the old one was claimed", async () => {
    let n = 0;
    const pairing = createPairingStore({ salt: "s", generate: () => `CODE${(n += 1)}` });
    const gate = createPairingGate({ identity: createGatewayIdentityStore(), pairing });
    await gate(stranger);
    expect(pairing.claim("CODE1").ok).toBe(true);
    const next = await gate(stranger);
    expect(next.kind === "challenge" && next.reply).toContain("CODE2");
  });

  it("keeps separate codes for separate strangers", async () => {
    let n = 0;
    const pairing = createPairingStore({ salt: "s", generate: () => `CODE${(n += 1)}` });
    const gate = createPairingGate({ identity: createGatewayIdentityStore(), pairing });
    const a = await gate(stranger);
    const b = await gate({ ...stranger, userId: "u2" });
    expect(a.kind === "challenge" && a.reply).toContain("CODE1");
    expect(b.kind === "challenge" && b.reply).toContain("CODE2");
  });
});
