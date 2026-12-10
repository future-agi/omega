import { describe, expect, it } from "vitest";
import { createPairingStore, generatePairingCode, type PairingPersistence, type PairingRecord } from "./pairing.js";
import { createGatewayIdentityStore, type IdentityLink, type IdentityPersistence } from "./identity-store.js";
import { createPairingGate } from "./gate.js";
import { createGatewayRunner } from "./runner.js";
import type { GatewayBrain, MessageEvent, MessageSource } from "./types.js";

function pairingMemory(): PairingPersistence {
  let rows: readonly PairingRecord[] = [];
  return { load: () => rows, save: (r) => { rows = r; } };
}
function identityMemory(): IdentityPersistence {
  let rows: readonly IdentityLink[] = [];
  return { load: () => rows, save: (r) => { rows = r; } };
}

const source = (userId = "u1"): MessageSource => ({ platform: "telegram", chatId: "c1", userId, chatType: "dm", userName: "Ada" });

describe("generatePairingCode", () => {
  it("produces an N-char code from the unambiguous alphabet (no 0/O/1/I/L)", () => {
    const code = generatePairingCode(6);
    expect(code).toHaveLength(6);
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]+$/);
  });
});

describe("createPairingStore", () => {
  it("issues a code, keeps only its hash, and claims it exactly once", () => {
    let t = 1000;
    const store = createPairingStore({ persistence: pairingMemory(), now: () => t, salt: "s", ttlMs: 10_000 });
    const { code } = store.issue(source());
    // pending never exposes the raw code
    expect(store.pending()[0]).not.toHaveProperty("code");
    expect(JSON.stringify(store.pending())).not.toContain(code);

    const first = store.claim(code);
    expect(first.ok).toBe(true);
    if (first.ok) { expect(first.record).toMatchObject({ platform: "telegram", platformUserId: "u1" }); }
    // single-use: a second claim of the same code fails
    expect(store.claim(code).ok).toBe(false);
  });

  it("rejects an expired code and prunes it", () => {
    let t = 0;
    const store = createPairingStore({ persistence: pairingMemory(), now: () => t, salt: "s", ttlMs: 5_000 });
    const { code } = store.issue(source());
    t = 6_000;
    const claim = store.claim(code);
    expect(claim).toEqual({ ok: false, reason: "expired" });
    expect(store.pending()).toHaveLength(0);
  });

  it("replaces a user's prior pending code when re-issued", () => {
    const store = createPairingStore({ persistence: pairingMemory(), salt: "s" });
    const a = store.issue(source("u1")).code;
    const b = store.issue(source("u1")).code;
    expect(store.pending()).toHaveLength(1);       // only the latest survives
    expect(store.claim(a).ok).toBe(false);          // old code no longer valid
    expect(store.claim(b).ok).toBe(true);
  });

  it("is case-insensitive and trims the claimed code", () => {
    const store = createPairingStore({ persistence: pairingMemory(), salt: "s", generate: () => "ABC123" });
    store.issue(source());
    expect(store.claim("  abc123 ").ok).toBe(true);
  });
});

describe("createGatewayIdentityStore", () => {
  it("links and resolves a platform user to an account; unlink revokes", () => {
    const store = createGatewayIdentityStore({ persistence: identityMemory(), now: () => 1 });
    expect(store.resolve("telegram", "u1")).toBeUndefined();
    store.link({ platform: "telegram", platformUserId: "u1", accountId: "acct-1", userName: "Ada" });
    expect(store.resolve("telegram", "u1")).toBe("acct-1");
    // re-link updates the account
    store.link({ platform: "telegram", platformUserId: "u1", accountId: "acct-2" });
    expect(store.resolve("telegram", "u1")).toBe("acct-2");
    expect(store.unlink("telegram", "u1")).toBe(true);
    expect(store.resolve("telegram", "u1")).toBeUndefined();
    expect(store.unlink("telegram", "u1")).toBe(false);
  });
});

describe("createPairingGate + runner (default-DENY sign-up)", () => {
  const brain: GatewayBrain = { async runTurn({ text, accountId }) { return `[${accountId ?? "none"}] ${text}`; } };
  const evt = (userId = "u1", messageId = "m1"): MessageEvent => ({ source: source(userId), text: "hello", messageId });

  it("challenges an unpaired user with a code (agent does NOT run), then allows once linked", async () => {
    const identity = createGatewayIdentityStore({ persistence: identityMemory() });
    const pairing = createPairingStore({ persistence: pairingMemory(), salt: "s", generate: () => "PAIR42" });
    const gate = createPairingGate({ identity, pairing });
    const runner = createGatewayRunner({ brain, gate });

    // Unknown user → challenge carrying the pairing code, no agent turn.
    const challenged = await runner.handle(evt("u1", "m1"));
    expect(challenged.status).toBe("challenge");
    expect(challenged.reply).toContain("PAIR42");

    // Owner approves: claim the code, link the user to an account.
    const claim = pairing.claim("PAIR42");
    expect(claim.ok).toBe(true);
    if (claim.ok) { identity.link({ platform: claim.record.platform, platformUserId: claim.record.platformUserId, accountId: "acct-9" }); }

    // Next message from the now-linked user runs the agent, metered to their account.
    const allowed = await runner.handle(evt("u1", "m2"));
    expect(allowed.status).toBe("ok");
    expect(allowed.reply).toBe("[acct-9] hello");
  });

  it("does not re-issue a code for a duplicate provider messageId", async () => {
    const issued: string[] = [];
    const identity = createGatewayIdentityStore({ persistence: identityMemory() });
    const pairing = createPairingStore({ persistence: pairingMemory(), salt: "s", generate: () => { const c = `C${issued.length}`; issued.push(c); return c; } });
    const runner = createGatewayRunner({ brain, gate: createPairingGate({ identity, pairing }) });
    await runner.handle(evt("u1", "same"));
    const dup = await runner.handle(evt("u1", "same"));
    expect(dup.status).toBe("duplicate");
    expect(issued).toHaveLength(1); // only one code ever issued
  });
});
