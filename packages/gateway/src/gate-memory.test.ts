import { describe, expect, it } from "vitest";
import { createPairingGate } from "./gate.js";
import { MAX_REMEMBERED_CHALLENGES, createChallengeMemory } from "./gate-memory.js";
import { createGatewayIdentityStore } from "./identity-store.js";
import { createPairingStore, type PairingStore } from "./pairing.js";
import type { MessageSource } from "./types.js";

describe("the pairing gate's memory of unpaired senders is bounded", () => {
  it("drops a stranger whose code expired, though that stranger never writes again", () => {
    let t = 1_000;
    const memory = createChallengeMemory({ now: () => t });
    memory.remember("telegram\u0000u1", { code: "CODE1", expiresAt: 2_000, challenges: 1 });
    memory.remember("telegram\u0000u2", { code: "CODE2", expiresAt: 9_000, challenges: 1 });
    t = 3_000;
    memory.remember("telegram\u0000u3", { code: "CODE3", expiresAt: 4_000, challenges: 1 });
    expect(memory.size).toBe(2);
    expect(memory.get("telegram\u0000u1")).toBeUndefined();
  });

  it("keeps at most `max` live entries, dropping the oldest", () => {
    const memory = createChallengeMemory({ now: () => 0, max: 2 });
    for (const user of ["u1", "u2", "u3"]) memory.remember(user, { code: user, expiresAt: 10_000, challenges: 1 });
    expect(memory.size).toBe(2);
    expect(memory.get("u1")).toBeUndefined();
    expect(memory.get("u3")?.code).toBe("u3");
  });

  it("forgets a sender on request", () => {
    const memory = createChallengeMemory({ now: () => 0 });
    memory.remember("u1", { code: "CODE1", expiresAt: 10_000, challenges: 1 });
    memory.forget("u1");
    expect(memory.size).toBe(0);
  });

  it("the gate still repeats a live code and issues a fresh one to a sender whose code expired", async () => {
    let t = 1_000;
    let n = 0;
    const pairing = createPairingStore({ salt: "s", now: () => t, ttlMs: 60_000, generate: () => `CODE${(n += 1)}` });
    const gate = createPairingGate({ identity: createGatewayIdentityStore(), pairing, now: () => t });
    const stranger: MessageSource = { platform: "telegram", chatId: "c1", userId: "u1", chatType: "dm" };
    const first = await gate(stranger);
    expect(await gate(stranger)).toEqual(first);
    t += 120_000;
    // Another stranger's code is issued after u1's expired; u1 then writes again and gets a new code.
    await gate({ ...stranger, userId: "u2" });
    const again = await gate(stranger);
    expect(again.kind === "challenge" && again.reply).toContain("CODE3");
  });

  it("the gate remembers at most MAX_REMEMBERED_CHALLENGES strangers: the oldest is issued a new code when it writes again", async () => {
    let issued = 0;
    const live: Array<{ platform: string; platformUserId: string; expiresAt: number }> = [];
    const pairing = {
      issue(source: MessageSource) {
        issued += 1;
        const record = { platform: source.platform, platformUserId: source.userId, expiresAt: 1_000_000 };
        live.push(record);
        return { code: `CODE${issued}`, expiresAt: record.expiresAt };
      },
      pending: () => live,
      claim: () => ({ ok: false })
    } as unknown as PairingStore;
    const gate = createPairingGate({ identity: createGatewayIdentityStore(), pairing, now: () => 0 });
    const stranger = (i: number): MessageSource => ({ platform: "telegram", chatId: `c${i}`, userId: `u${i}`, chatType: "dm" });
    for (let i = 0; i <= MAX_REMEMBERED_CHALLENGES; i += 1) await gate(stranger(i));
    expect(issued).toBe(MAX_REMEMBERED_CHALLENGES + 1);
    const again = await gate(stranger(0));
    expect(again.kind === "challenge" && again.reply).toContain(`CODE${MAX_REMEMBERED_CHALLENGES + 2}`);
  });
});
