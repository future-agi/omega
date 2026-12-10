import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_LAST_REFRESH_META, type ForeignCredentialResult } from "./foreign-readers.js";
import { RedactedSecret } from "./redacted-secret.js";
import { REUSE_SOURCE_FINGERPRINT_META, synchronizeReusedCredential } from "./reuse-sync.js";
import { OmegaConnectStore, type ConnectCredential } from "./store.js";

describe("reused OAuth credential synchronization", () => {
  let home: string;
  let store: OmegaConnectStore;

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-reuse-sync-"));
    store = new OmegaConnectStore({ dir: home });
    await store.acknowledgeTos("2026-07-09T00:00:00.000Z");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("durably replaces a reused OAuth credential when Codex has a newer, different token", async () => {
    await store.setCredential(reusedOauth("old-access", "old-refresh", "2026-07-09T01:22:00.000Z"));
    const config = await store.load();
    const foreign = reusedOauth("fresh-access", "fresh-refresh", "2026-07-09T11:55:00.000Z");

    const synchronized = await synchronizeReusedCredential({
      vendor: "openai",
      config,
      store,
      readForeignCredential: async () => foreignResult(foreign)
    });

    expect(synchronized?.secret.reveal()).toBe("fresh-access");
    expect(synchronized?.refreshToken?.reveal()).toBe("fresh-refresh");
    expect(synchronized?.meta?.[REUSE_SOURCE_FINGERPRINT_META]).toMatch(/^sha256:[a-f0-9]{64}$/);
    const persisted = (await store.load()).credentials.openai;
    expect(persisted?.secret.reveal()).toBe("fresh-access");
    expect(persisted?.meta?.[CODEX_LAST_REFRESH_META]).toBe("2026-07-09T11:55:00.000Z");
    const diagnostics = `${JSON.stringify(synchronized)}\n${inspect(synchronized)}`;
    expect(diagnostics).not.toContain("fresh-access");
    expect(diagnostics).not.toContain("fresh-refresh");
  });

  it("refuses an uncommitted foreign generation when guarded persistence fails", async () => {
    await store.setCredential(reusedOauth("old-access", "old-refresh", "2026-07-09T01:22:00.000Z"));
    vi.spyOn(store, "setCredential").mockRejectedValueOnce(
      new Error("write failed while handling fresh-access and fresh-refresh")
    );

    const synchronized = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () =>
        foreignResult(reusedOauth("fresh-access", "fresh-refresh", "2026-07-09T11:55:00.000Z"))
    });

    expect(synchronized === undefined, "unknown guarded commit refuses").toBe(true);
    expect(synchronized?.refreshToken === undefined, "no uncommitted refresh token").toBe(true);
    expect((await store.load()).credentials.openai?.secret.reveal() === "old-access", "stored generation retained").toBe(true);
    const diagnostics = `${JSON.stringify(synchronized)}\n${inspect(synchronized)}`;
    expect(diagnostics).not.toContain("fresh-access");
    expect(diagnostics).not.toContain("fresh-refresh");
  });

  it("resolves an empty CODEX_HOME through the supplied HOME instead of the working directory", async () => {
    await store.setCredential(reusedOauth("old-access", "old-refresh", "2026-07-09T01:22:00.000Z"));
    const codexDirectory = path.join(home, ".codex");
    mkdirSync(codexDirectory);
    writeFileSync(path.join(codexDirectory, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      last_refresh: "2026-07-09T11:55:00.000Z",
      tokens: {
        access_token: "home-access",
        refresh_token: "home-refresh",
        account_id: "acct_home"
      }
    }));

    const synchronized = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      env: { HOME: home, CODEX_HOME: "" } as NodeJS.ProcessEnv
    });

    expect(synchronized?.secret.reveal()).toBe("home-access");
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe("home-access");
  });

  it("does not write when the current foreign credential fingerprint is unchanged", async () => {
    await store.setCredential(reusedOauth("same-access", "same-refresh", "2026-07-09T11:55:00.000Z"));
    const before = readFileSync(store.file, "utf8");
    const save = vi.spyOn(store, "save");

    const synchronized = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () =>
        foreignResult(reusedOauth("same-access", "same-refresh", "2026-07-09T11:55:00.000Z"))
    });

    expect(save).not.toHaveBeenCalled();
    expect(readFileSync(store.file, "utf8")).toBe(before);
    expect(synchronized?.meta?.[REUSE_SOURCE_FINGERPRINT_META]).toMatch(/^sha256:/);
  });

  it("does not roll an Omega-refreshed copy back when the observed Codex fingerprint is unchanged", async () => {
    const foreign = reusedOauth("codex-access", "codex-refresh", "2026-07-09T11:55:00.000Z");
    await store.setCredential(reusedOauth("older-copy", "older-copy-refresh", "2026-07-09T01:22:00.000Z"));
    const firstSync = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () => foreignResult(foreign)
    });
    expect(firstSync?.meta?.[REUSE_SOURCE_FINGERPRINT_META]).toMatch(/^sha256:/);
    await store.setCredential({
      ...firstSync!,
      secret: new RedactedSecret("omega-refreshed-access", "openai-oauth"),
      refreshToken: new RedactedSecret("omega-refreshed-refresh", "openai-refresh")
    });
    const save = vi.spyOn(store, "save");

    const nextStartup = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () => foreignResult(foreign)
    });

    expect(nextStartup?.secret.reveal()).toBe("omega-refreshed-access");
    expect(nextStartup?.refreshToken?.reveal()).toBe("omega-refreshed-refresh");
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps the stored credential when the foreign store is absent or unreadable", async () => {
    await store.setCredential(reusedOauth("working-access", "working-refresh", "2026-07-09T01:22:00.000Z"));
    const config = await store.load();
    const save = vi.spyOn(store, "save");

    const absent = await synchronizeReusedCredential({
      vendor: "openai",
      config,
      store,
      readForeignCredential: async () => ({ ok: false, reason: "absent" })
    });
    const unreadable = await synchronizeReusedCredential({
      vendor: "openai",
      config,
      store,
      readForeignCredential: async () => {
        throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      }
    });

    expect(absent?.secret.reveal()).toBe("working-access");
    expect(unreadable?.secret.reveal()).toBe("working-access");
    expect(save).not.toHaveBeenCalled();
  });

  it("does not probe the foreign store without the persisted ToS acknowledgment", async () => {
    await store.setCredential(reusedOauth("working-access", "working-refresh"));
    const config = { ...(await store.load()), tosAcknowledged: false } as const;
    const readForeignCredential = vi.fn(async () => foreignResult(reusedOauth("foreign-access", "foreign-refresh")));
    const save = vi.spyOn(store, "save");

    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config,
      store,
      readForeignCredential
    });

    expect(result?.secret.reveal()).toBe("working-access");
    expect(readForeignCredential).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ["manual API key", { vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("manual-key", "key"), source: "manual" }],
    ["reused API key", { vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("reused-key", "key"), source: "reuse" }],
    ["Omega-native OAuth", { vendor: "openai", authMode: "oauth", secret: new RedactedSecret("native-oauth", "oauth"), source: "login" }],
    ["manual OAuth", { vendor: "openai", authMode: "oauth", secret: new RedactedSecret("manual-oauth", "oauth"), source: "manual" }]
  ] as const)("does not read or overwrite a %s credential", async (_label, credential) => {
    await store.setCredential(credential);
    const readForeignCredential = vi.fn(async () => foreignResult(reusedOauth("foreign-access", "foreign-refresh")));
    const save = vi.spyOn(store, "save");

    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential
    });

    expect(readForeignCredential).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(result?.secret.reveal()).toBe(credential.secret.reveal());
  });

  it("does not overwrite a manual credential saved while the foreign read is in flight", async () => {
    await store.setCredential(reusedOauth("old-access", "old-refresh", "2026-07-09T01:22:00.000Z"));
    const manual: ConnectCredential = {
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("manual-wins", "openai-apiKey"),
      source: "manual"
    };

    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () => {
        await store.setCredential(manual);
        return foreignResult(reusedOauth("foreign-access", "foreign-refresh", "2026-07-09T11:55:00.000Z"));
      }
    });

    expect(result?.authMode).toBe("apiKey");
    expect(result?.secret.reveal()).toBe("manual-wins");
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe("manual-wins");
  });

  it("does not roll back to a different Codex token with an older refresh timestamp", async () => {
    await store.setCredential(reusedOauth("current-access", "current-refresh", "2026-07-09T11:55:00.000Z"));
    const save = vi.spyOn(store, "save");
    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () =>
        foreignResult(reusedOauth("older-access", "older-refresh", "2026-07-09T01:22:00.000Z"))
    });

    expect(result?.secret.reveal()).toBe("current-access");
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["invalid", "not-a-timestamp"]
  ] as const)("does not accept a different Codex token with a %s timestamp after ordering the source", async (_label, refreshedAt) => {
    await store.setCredential(reusedOauth("current-access", "current-refresh", "2026-07-09T11:55:00.000Z"));
    const save = vi.spyOn(store, "save");

    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () =>
        foreignResult(reusedOauth("unorderable-access", "unorderable-refresh", refreshedAt))
    });

    expect(result?.secret.reveal()).toBe("current-access");
    expect(save).not.toHaveBeenCalled();
  });

  it("does not retain a stale account id when adopting a new foreign token", async () => {
    await store.setCredential({
      ...reusedOauth("current-access", "current-refresh", "2026-07-09T01:22:00.000Z"),
      meta: {
        chatgptAccountId: "acct_stale",
        [CODEX_LAST_REFRESH_META]: "2026-07-09T01:22:00.000Z",
        omegaMetadata: "preserve-me"
      }
    });
    const foreign = reusedOauth("new-access", "new-refresh", "2026-07-09T11:55:00.000Z");
    const result = await synchronizeReusedCredential({
      vendor: "openai",
      config: await store.load(),
      store,
      readForeignCredential: async () => foreignResult({
        ...foreign,
        meta: { [CODEX_LAST_REFRESH_META]: "2026-07-09T11:55:00.000Z" }
      })
    });

    expect(result?.meta?.chatgptAccountId).toBeUndefined();
    expect(result?.meta?.omegaMetadata).toBe("preserve-me");
  });
});

function reusedOauth(accessToken: string, refreshToken: string, refreshedAt?: string): ConnectCredential {
  return {
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret(accessToken, "openai-oauth"),
    refreshToken: new RedactedSecret(refreshToken, "openai-refresh"),
    source: "reuse",
    meta: {
      chatgptAccountId: "acct_test",
      ...(refreshedAt !== undefined ? { [CODEX_LAST_REFRESH_META]: refreshedAt } : {})
    }
  };
}

function foreignResult(credential: ConnectCredential): ForeignCredentialResult {
  return { ok: true, credential, origin: "isolated-codex-auth.json" };
}
