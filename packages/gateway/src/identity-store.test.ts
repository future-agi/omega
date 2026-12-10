import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsIdentityStore } from "./fs-stores.js";
import { createPairingGate } from "./gate.js";
import { createPairingStore } from "./pairing.js";
import { createGatewayIdentityStore, type IdentityLink, type IdentityPersistence } from "./identity-store.js";

describe("gateway identity store", () => {
  it("resolves nothing for an unlinked user, then the account once linked", () => {
    const store = createGatewayIdentityStore();
    expect(store.resolve("slack", "U1")).toBeUndefined();
    store.link({ platform: "slack", platformUserId: "U1", accountId: "acct-1" });
    expect(store.resolve("slack", "U1")).toBe("acct-1");
  });

  it("keys on platform AND user id: the same id on two platforms is two people", () => {
    const store = createGatewayIdentityStore();
    store.link({ platform: "slack", platformUserId: "42", accountId: "acct-slack" });
    store.link({ platform: "telegram", platformUserId: "42", accountId: "acct-tg" });
    expect(store.resolve("slack", "42")).toBe("acct-slack");
    expect(store.resolve("telegram", "42")).toBe("acct-tg");
    expect(store.unlink("slack", "42")).toBe(true);
    expect(store.resolve("telegram", "42")).toBe("acct-tg");
  });

  it("does not match by prefix, case or whitespace", () => {
    const store = createGatewayIdentityStore();
    store.link({ platform: "slack", platformUserId: "U1", accountId: "a" });
    for (const [p, u] of [["slack", "U"], ["slack", "u1"], ["slack", "U1 "], ["Slack", "U1"], ["slac", "U1"]] as const) {
      expect(store.resolve(p, u)).toBeUndefined();
    }
  });

  it("re-linking replaces the one link (never two rows) and stamps the new time and name", () => {
    let t = 1000;
    const store = createGatewayIdentityStore({ now: () => t });
    store.link({ platform: "slack", platformUserId: "U1", accountId: "old", userName: "Ada" });
    t = 2000;
    store.link({ platform: "slack", platformUserId: "U1", accountId: "new" });
    expect(store.links()).toEqual([{ platform: "slack", platformUserId: "U1", accountId: "new", linkedAt: 2000 }]);
    expect(store.resolve("slack", "U1")).toBe("new");
  });

  it("unlink reports whether a link existed and is idempotent", () => {
    const store = createGatewayIdentityStore();
    store.link({ platform: "slack", platformUserId: "U1", accountId: "a" });
    expect(store.unlink("slack", "U1")).toBe(true);
    expect(store.unlink("slack", "U1")).toBe(false);
    expect(store.unlink("slack", "never")).toBe(false);
    expect(store.resolve("slack", "U1")).toBeUndefined();
  });

  it("goes through the injected persistence: every change is saved and reads are fresh", () => {
    let rows: readonly IdentityLink[] = [];
    let saves = 0;
    const persistence: IdentityPersistence = { load: () => rows, save: (r) => { saves += 1; rows = r; } };
    const store = createGatewayIdentityStore({ persistence });
    store.link({ platform: "slack", platformUserId: "U1", accountId: "a" });
    // another process rewrites the file: the next read sees it (no cache)
    rows = [{ platform: "slack", platformUserId: "U9", accountId: "z", linkedAt: 1 }];
    expect(store.resolve("slack", "U1")).toBeUndefined();
    expect(store.resolve("slack", "U9")).toBe("z");
    store.link({ platform: "slack", platformUserId: "U2", accountId: "b" });
    expect(store.links().map((l) => l.platformUserId).sort()).toEqual(["U2", "U9"]);
    expect(saves).toBe(2);
  });

  it("property: after any random link/unlink sequence the store equals a plain Map model", () => {
    let seed = 7;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const store = createGatewayIdentityStore();
    const model = new Map<string, string>();
    for (let i = 0; i < 400; i += 1) {
      const platform = ["slack", "telegram", "whatsapp"][rand(3)]!;
      const user = `u${rand(5)}`;
      if (rand(3) === 0) {
        expect(store.unlink(platform, user)).toBe(model.delete(`${platform}\u0000${user}`));
      } else {
        const account = `a${i}`;
        store.link({ platform, platformUserId: user, accountId: account });
        model.set(`${platform}\u0000${user}`, account);
      }
      expect(store.links()).toHaveLength(model.size);
    }
    for (const [key, account] of model) {
      const [platform, user] = key.split("\u0000");
      expect(store.resolve(platform!, user!)).toBe(account);
    }
  });
});

describe("fs-backed identity store under a damaged file", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "omega-gw-id-")); env = { OMEGA_HOME: home }; });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });
  const file = () => path.join(home, "gateway-identity.json");

  it("fails closed (nobody linked) on garbage, then a fresh link repairs the file", () => {
    writeFileSync(file(), "{not json");
    const store = createFsIdentityStore(env);
    expect(store.resolve("slack", "U1")).toBeUndefined();
    store.link({ platform: "slack", platformUserId: "U1", accountId: "a" });
    expect(createFsIdentityStore(env).resolve("slack", "U1")).toBe("a");
  });

  it("ignores a rows value that is not an array", () => {
    writeFileSync(file(), JSON.stringify({ rows: "oops" }));
    expect(createFsIdentityStore(env).links()).toEqual([]);
  });

  it("one malformed row (null, a string, a number) does not break lookups of the good rows", () => {
    writeFileSync(file(), JSON.stringify({ rows: [null, "x", 5, { platform: "slack", platformUserId: "U1", accountId: "a", linkedAt: 1 }] }));
    const store = createFsIdentityStore(env);
    expect(store.resolve("slack", "U1")).toBe("a");
    expect(store.resolve("slack", "U2")).toBeUndefined();
    expect(store.unlink("slack", "U2")).toBe(false);
  });

  it("a row that lacks an account id never authorises anyone", () => {
    writeFileSync(file(), JSON.stringify({ rows: [{ platform: "slack", platformUserId: "U1", linkedAt: 1 }] }));
    expect(createFsIdentityStore(env).resolve("slack", "U1")).toBeUndefined();
  });

  it("an empty or non-string account id never authorises anyone", () => {
    writeFileSync(file(), JSON.stringify({ rows: [
      { platform: "slack", platformUserId: "U1", accountId: "", linkedAt: 1 },
      { platform: "slack", platformUserId: "U2", accountId: 5, linkedAt: 1 },
      { platform: "slack", platformUserId: "U3", accountId: null, linkedAt: 1 }
    ] }));
    const store = createFsIdentityStore(env);
    for (const u of ["U1", "U2", "U3"]) { expect(store.resolve("slack", u)).toBeUndefined(); }
    expect(store.links()).toEqual([]);
  });

  it("the pairing gate challenges a sender whose stored row is damaged instead of allowing them", async () => {
    writeFileSync(file(), JSON.stringify({ rows: [{ platform: "slack", platformUserId: "U1", accountId: "", linkedAt: 1 }, { platform: "slack", platformUserId: "U2", accountId: 5, linkedAt: 1 }] }));
    const gate = createPairingGate({ identity: createFsIdentityStore(env), pairing: createPairingStore({ salt: "s" }) });
    for (const userId of ["U1", "U2"]) {
      const decision = await gate({ platform: "slack", chatId: "c", userId, chatType: "dm" });
      expect(decision.kind).toBe("challenge");
    }
  });
});
