import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { accountCommand } from "../account-command.js";
import {
  attachWithRefresh,
  ensureFreshAccountSession,
  refreshAccountSession,
} from "./attach-client.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaAccountStore } from "./session-store.js";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function tempStore(): OmegaAccountStore {
  const root = mkdtempSync(path.join(tmpdir(), "omega-rotating-auth-"));
  roots.push(root);
  return new OmegaAccountStore({ dir: root });
}

function collector(): { readonly stream: NodeJS.WritableStream; text(): string } {
  const chunks: string[] = [];
  return {
    stream: {
      write: (chunk: string) => (chunks.push(chunk), true),
    } as unknown as NodeJS.WritableStream,
    text: () => chunks.join(""),
  };
}

const BUNDLE_ATTACHMENT = {
  schemaVersion: "omega-cli-session/v1",
  account: { id: "acct-dev", email: "dev@example.test" },
  org: { id: "org-oss", name: "OSS Builders", role: "owner", personal: true, seats: 1 },
  billingAccountId: "org-oss",
  memory: {
    id: "org:org-oss",
    kind: "org",
    tenantId: "acct-dev",
    orgId: "org-oss",
    readable: true,
  },
  rateCardVersion: "2030-06-01.v1",
  bundleStatus: {
    schemaVersion: "omega-bundle-status/v1",
    planTier: "pro_tier",
    tierName: "Hosted Pro Plan",
    promoActive: true,
    promoLabel: "Seasonal Promo",
    promoExpiresAt: "2030-09-01T00:00:00.000Z",
    noAutoChargeNotice: "no auto-charge (opt-in required after promo)",
    usagePct: 38,
    window5hPct: 22,
    windowWeeklyPct: 40,
    windowResetsAt: "2030-08-05T18:00:00.000Z",
    fallbackActive: false,
    modelTierBadges: {
      "acme/open-model": { badge: "included", label: "Included · ZDR", zdrVerified: true },
      "acme/frontier-model": { badge: "frontier", label: "Frontier", zdrVerified: false },
      "acme/fast-model": { badge: "fallback", label: "Fallback", zdrVerified: true },
    },
    zdrVerified: true,
    autoChargeAfterPromo: false,
    promoWave: "wave_1",
  },
  models: [
    {
      modelId: "acme/open-model",
      access: "included",
      reason: "included_in_plan",
      orgDefault: true,
      tierBadge: "included",
      tierBadgeLabel: "Included · ZDR",
      zdrVerified: true,
    },
    {
      modelId: "acme/frontier-model",
      access: "omega_served",
      tierBadge: "frontier",
      tierBadgeLabel: "Frontier",
      rate: { inputPer1MUsd: 5, outputPer1MUsd: 25, provisional: false, source: "card" },
    },
    {
      modelId: "acme/fast-model",
      access: "included",
      reason: "included_in_plan",
      tierBadge: "fallback",
      tierBadgeLabel: "Fallback",
      zdrVerified: true,
    },
  ],
  notices: [],
};

describe("device-bound rotating refresh tokens & token_family_revoked UX", () => {
  it("creates a stable 0600 deviceId that survives session clear and rejects loose permissions", async () => {
    const store = tempStore();
    const first = await store.getOrCreateDeviceId();
    expect(first).toMatch(/^dev_[0-9a-f-]{36}$/);
    expect((statSync(store.deviceIdFile).mode & 0o777).toString(8)).toBe("600");

    await store.save({
      version: 1,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_1", "s"),
      gatewayJwt: new RedactedSecret("jwt_1", "j"),
      refreshToken: new RedactedSecret("rt_1", "r"),
      deviceId: first,
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-01T00:00:00.000Z",
    });
    expect(await store.clear()).toBe(true);
    expect(existsSync(store.file)).toBe(false);
    // Re-login on the same machine reuses the exact same deviceId.
    expect(await store.getOrCreateDeviceId()).toBe(first);

    chmodSync(store.deviceIdFile, 0o644);
    await expect(store.readDeviceId()).rejects.toThrow(/group\/other-accessible/);
  });

  it("binds login to deviceId, stores gatewayJwt + refreshToken redacted in memory, and never leaks secrets", async () => {
    const store = tempStore();
    const out = collector();
    const seen: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const sessTok = "omega_sess_initial_secret";
    const gwJwt = "omega_gw_jwt_short_lived_secret";
    const rtTok = "omega_rt_single_use_secret_1";

    const code = await accountCommand(
      [
        "login",
        "--server",
        "https://omega.test",
        "--email",
        "dev@example.test",
        "--code",
        "999111",
      ],
      {
        stdout: out.stream,
        store,
        now: () => new Date("2030-08-05T15:45:00.000Z"),
        fetch: async (url, init) => {
          const body =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : undefined;
          seen.push({ url, ...(body !== undefined ? { body } : {}) });
          if (url.endsWith("/auth/email/verify")) {
            return new Response(
              JSON.stringify({
                account: { id: "acct-dev", email: "dev@example.test" },
                session: {
                  token: sessTok,
                  expiresAt: "2030-06-05T16:00:00.000Z",
                  gatewayJwt: gwJwt,
                  gatewayJwtExpiresAt: "2030-06-05T15:55:00.000Z",
                  refreshToken: rtTok,
                  refreshExpiresAt: "2030-07-05T00:00:00.000Z",
                  deviceId: body?.deviceId,
                  tokenFamilyId: "fam_abc",
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify(BUNDLE_ATTACHMENT), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );

    expect(code).toBe(0);
    const verify = seen.find((req) => req.url.endsWith("/auth/email/verify"));
    const deviceId = await store.readDeviceId();
    expect(verify?.body?.deviceId).toBe(deviceId);

    const saved = await store.load();
    expect(saved?.gatewayJwt?.reveal()).toBe(gwJwt);
    expect(saved?.refreshToken?.reveal()).toBe(rtTok);
    expect(saved?.deviceId).toBe(deviceId);
    expect(saved?.tokenFamilyId).toBe("fam_abc");

    // No secret escapes via stdout, JSON.stringify, or String().
    const printed = out.text();
    for (const secret of [sessTok, gwJwt, rtTok]) {
      expect(printed).not.toContain(secret);
      expect(JSON.stringify(saved)).not.toContain(secret);
    }
    expect(String(saved!.gatewayJwt)).not.toContain(gwJwt);
    expect(String(saved!.refreshToken)).not.toContain(rtTok);

    // Also verifies non-blocking server-provided promo & rolling windows printout on status/login.
    expect(printed).toContain("Hosted Pro Plan · Seasonal Promo · ZDR verified");
    expect(printed).toContain("no auto-charge (opt-in required after promo)");
    expect(printed).toContain("38% cycle · 22% (5h) · 40% (weekly)");
    expect(printed).toContain("resets in 2h 15m");
  });

  it("proactively rotates an expiring single-use refresh token, persists the rotated pair, and attaches cleanly", async () => {
    const store = tempStore();
    const deviceId = await store.getOrCreateDeviceId();
    await store.save({
      version: 1,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_expiring_1", "s"),
      expiresAt: "2030-06-05T15:45:20.000Z",
      gatewayJwt: new RedactedSecret("gw_jwt_1", "j"),
      gatewayJwtExpiresAt: "2030-06-05T15:45:10.000Z",
      refreshToken: new RedactedSecret("rt_once_1", "r"),
      deviceId,
      tokenFamilyId: "fam_rot",
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-05T15:00:00.000Z",
    });

    const seen: Array<{ url: string; auth: string | null; body?: Record<string, unknown> }> = [];
    const out = collector();
    const code = await accountCommand(["status"], {
      stdout: out.stream,
      store,
      now: () => new Date("2030-06-05T15:45:00.000Z"),
      fetch: async (url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        seen.push({ url, auth, ...(body !== undefined ? { body } : {}) });
        if (url.endsWith("/auth/refresh")) {
          return new Response(
            JSON.stringify({
              session: {
                token: "sess_rotated_2",
                accountId: "acct-dev",
                expiresAt: "2030-06-05T16:00:00.000Z",
                gatewayJwt: "gw_jwt_2",
                gatewayJwtExpiresAt: "2030-06-05T15:55:00.000Z",
                refreshToken: "rt_once_2",
                deviceId,
                tokenFamilyId: "fam_rot",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(BUNDLE_ATTACHMENT), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(code).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({
      url: "https://omega.test/auth/refresh",
      auth: null,
      body: { refreshToken: "rt_once_1", deviceId },
    });
    expect(seen[1]!.url).toBe("https://omega.test/auth/cli/session");
    expect(seen[1]!.auth).toBe("Bearer sess_rotated_2");

    // On-disk store atomically replaced the consumed single-use refresh token with the new one.
    const reloaded = await store.load();
    expect(reloaded?.token.reveal()).toBe("sess_rotated_2");
    expect(reloaded?.gatewayJwt?.reveal()).toBe("gw_jwt_2");
    expect(reloaded?.refreshToken?.reveal()).toBe("rt_once_2");
    expect(readFileSync(store.file, "utf8")).not.toContain("rt_once_1");
  });

  it("purges local session and prompts clean re-login when server returns token_family_revoked or TOKEN_FAMILY_REVOKED", async () => {
    for (const serverCode of ["token_family_revoked", "TOKEN_FAMILY_REVOKED"] as const) {
      const store = tempStore();
      const deviceId = await store.getOrCreateDeviceId();
      await store.save({
        version: 1,
        serverUrl: "https://omega.test",
        token: new RedactedSecret("sess_stolen_1", "s"),
        expiresAt: "2030-06-05T15:00:00.000Z",
        refreshToken: new RedactedSecret("rt_reused_secret", "r"),
        deviceId,
        tokenFamilyId: "fam_revoked",
        accountId: "acct-dev",
        email: "dev@example.test",
        loggedInAt: "2030-06-05T14:00:00.000Z",
      });

      const out = collector();
      const err = collector();
      const code = await accountCommand(["status"], {
        stdout: out.stream,
        stderr: err.stream,
        store,
        now: () => new Date("2030-08-05T15:45:00.000Z"),
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: serverCode,
                message: "Refresh token reuse detected.",
              },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
      });

      expect(code).toBe(1);
      // Local session file is purged immediately; stable deviceId remains intact for clean re-login.
      expect(await store.load()).toBeUndefined();
      expect(existsSync(store.file)).toBe(false);
      expect(await store.readDeviceId()).toBe(deviceId);
      // Clear security prompt with zero secret leakage.
      expect(err.text()).toContain("token_family_revoked");
      expect(err.text()).toContain("purged");
      expect(err.text()).toContain("omega account login");
      expect(err.text()).not.toContain("rt_reused_secret");
      expect(err.text()).not.toContain("sess_stolen_1");
    }
  });

  it("supports explicit `omega account refresh` and `omega account models --tier <badge>` filtering", async () => {
    const store = tempStore();
    const deviceId = await store.getOrCreateDeviceId();
    await store.save({
      version: 1,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_1", "s"),
      refreshToken: new RedactedSecret("rt_1", "r"),
      deviceId,
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-05T14:00:00.000Z",
    });

    const refreshOut = collector();
    const refreshCode = await accountCommand(["refresh"], {
      stdout: refreshOut.stream,
      store,
      fetch: async () =>
        new Response(
          JSON.stringify({
            session: {
              token: "sess_2",
              accountId: "acct-dev",
              expiresAt: "2030-06-05T17:00:00.000Z",
              refreshToken: "rt_2",
              deviceId,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(refreshCode).toBe(0);
    expect(refreshOut.text()).toContain("Session rotated for dev@example.test");
    expect((await store.load())?.refreshToken?.reveal()).toBe("rt_2");

    const allOut = collector();
    expect(
      await accountCommand(["models"], {
        stdout: allOut.stream,
        store,
        fetch: async () =>
          new Response(JSON.stringify(BUNDLE_ATTACHMENT), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).toBe(0);
    expect(allOut.text()).toContain("[Included · ZDR]");
    expect(allOut.text()).toContain("[Frontier]");
    expect(allOut.text()).toContain("[Fallback]");

    const includedOnly = collector();
    expect(
      await accountCommand(["models", "--tier", "included"], {
        stdout: includedOnly.stream,
        store,
        fetch: async () =>
          new Response(JSON.stringify(BUNDLE_ATTACHMENT), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).toBe(0);
    expect(includedOnly.text()).toContain("acme/open-model");
    expect(includedOnly.text()).not.toContain("acme/frontier-model");
    expect(includedOnly.text()).not.toContain("acme/fast-model");

    const badTierErr = collector();
    expect(
      await accountCommand(["models", "--tier", "invalid tier!"], {
        stdout: collector().stream,
        stderr: badTierErr.stream,
        store,
      }),
    ).toBe(2);
    expect(badTierErr.text()).toContain("Invalid tier");
  });

  it("purges stored session if /auth/cli/session returns 401 with token_family_revoked", async () => {
    const store = tempStore();
    await store.save({
      version: 1,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_revoked", "s"),
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-05T14:00:00.000Z",
    });
    const err = collector();
    const code = await accountCommand(["whoami"], {
      stdout: collector().stream,
      stderr: err.stream,
      store,
      fetch: async () =>
        new Response(JSON.stringify({ code: "token_family_revoked", message: "Family revoked" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(code).toBe(1);
    expect(await store.load()).toBeUndefined();
    expect(err.text()).toContain("token_family_revoked");
  });

  it("redacts reflected refresh tokens in refreshAccountSession errors and purges store on post-refresh revocation", async () => {
    const secretRefresh = "rt_echoed_secret_value_xyz";
    let caught: unknown;
    try {
      await refreshAccountSession(
        "https://omega.test",
        { refreshToken: new RedactedSecret(secretRefresh, "r"), deviceId: "dev_12345678" },
        async () =>
          new Response(
            JSON.stringify({
              code: "refresh_token_invalid",
              message: `Bad token: ${secretRefresh}`,
            }),
            {
              status: 401,
              headers: { "content-type": "application/json" },
            },
          ),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(secretRefresh);
    expect((caught as Error).message).toContain("[REDACTED]");

    // If initial /auth/cli/session returns plain 401, refresh succeeds, and the retry /auth/cli/session
    // returns token_family_revoked, attachWithRefresh must purge the newly-saved session too.
    const store = tempStore();
    const deviceId = await store.getOrCreateDeviceId();
    const initial = {
      version: 1 as const,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_1", "s"),
      refreshToken: new RedactedSecret("rt_1", "r"),
      deviceId,
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-05T14:00:00.000Z",
    };
    await store.save(initial);
    let attachCalls = 0;
    await expect(
      attachWithRefresh(store, initial, async (url) => {
        if (url.endsWith("/auth/refresh")) {
          return new Response(
            JSON.stringify({
              session: { token: "sess_2", accountId: "acct-dev", refreshToken: "rt_2", deviceId },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        attachCalls += 1;
        if (attachCalls === 1) {
          return new Response(JSON.stringify({ message: "expired" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ code: "TOKEN_FAMILY_REVOKED", message: "revoked" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }),
    ).rejects.toThrow(/token_family_revoked/);
    expect(await store.load()).toBeUndefined();
  });

  it("refreshes expiring sessions and purges on revocation in watch and org subcommands", async () => {
    const store = tempStore();
    const deviceId = await store.getOrCreateDeviceId();
    await store.save({
      version: 1,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_old", "s"),
      expiresAt: "2030-06-05T15:00:10.000Z",
      refreshToken: new RedactedSecret("rt_watch_1", "r"),
      deviceId,
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-05T14:00:00.000Z",
    });

    const err = collector();
    const watchCode = await accountCommand(["watch", "conv_123"], {
      stdout: collector().stream,
      stderr: err.stream,
      store,
      now: () => new Date("2030-06-05T15:00:00.000Z"),
      fetch: async (url) => {
        if (url.endsWith("/auth/refresh")) {
          return new Response(
            JSON.stringify({
              session: {
                token: "sess_new",
                accountId: "acct-dev",
                refreshToken: "rt_watch_2",
                deviceId,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ code: "token_family_revoked", message: "revoked during watch" }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          },
        );
      },
    });
    expect(watchCode).toBe(1);
    expect(await store.load()).toBeUndefined();
    expect(err.text()).toContain("token_family_revoked");

    // Org subcommand purges local store if governance call returns token_family_revoked.
    await store.save({
      version: 1,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_org", "s"),
      deviceId,
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-05T14:00:00.000Z",
    });
    const orgErr = collector();
    const orgCode = await accountCommand(["org", "members", "list"], {
      stdout: collector().stream,
      stderr: orgErr.stream,
      store,
      fetch: async (url) => {
        if (url.endsWith("/auth/cli/session")) {
          return new Response(JSON.stringify(BUNDLE_ATTACHMENT), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ error: { code: "TOKEN_FAMILY_REVOKED", message: "revoked" } }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          },
        );
      },
    });
    expect(orgCode).toBe(1);
    expect(await store.load()).toBeUndefined();
    expect(orgErr.text()).toContain("token_family_revoked");
  });

  it("converges concurrent getOrCreateDeviceId calls to one stable deviceId", async () => {
    const store = tempStore();
    const ids = await Promise.all(Array.from({ length: 8 }, () => store.getOrCreateDeviceId()));
    expect(new Set(ids).size).toBe(1);
    expect(await store.readDeviceId()).toBe(ids[0]);
  });

  it("adopts a concurrently rotated on-disk session instead of replaying a consumed single-use refresh token", async () => {
    const store = tempStore();
    const deviceId = await store.getOrCreateDeviceId();
    const staleInMemory = {
      version: 1 as const,
      serverUrl: "https://omega.test",
      token: new RedactedSecret("sess_stale_1", "s"),
      expiresAt: "2030-06-05T15:00:10.000Z",
      refreshToken: new RedactedSecret("rt_consumed_1", "r"),
      deviceId,
      accountId: "acct-dev",
      email: "dev@example.test",
      loggedInAt: "2030-06-05T14:00:00.000Z",
    };
    const alreadyRotatedOnDisk = {
      ...staleInMemory,
      token: new RedactedSecret("sess_fresh_2", "s"),
      expiresAt: "2030-06-05T16:00:00.000Z",
      refreshToken: new RedactedSecret("rt_fresh_2", "r"),
    };
    await store.save(alreadyRotatedOnDisk);

    const seenUrls: string[] = [];
    const refreshed = await ensureFreshAccountSession(
      store,
      staleInMemory,
      async (url) => {
        seenUrls.push(url);
        return new Response("should not be called", { status: 500 });
      },
      { now: () => new Date("2030-06-05T15:00:00.000Z") },
    );
    expect(seenUrls).toEqual([]);
    expect(refreshed.token.reveal()).toBe("sess_fresh_2");
    expect(refreshed.refreshToken?.reveal()).toBe("rt_fresh_2");

    // Also verifies attachWithRefresh adopts the rotated disk token on 401 without calling /auth/refresh.
    const nonExpiringStale = {
      ...staleInMemory,
      expiresAt: "2030-06-05T17:00:00.000Z",
    };
    await store.save(alreadyRotatedOnDisk);
    const seenAttach: Array<{ url: string; auth: string | null }> = [];
    const attached = await attachWithRefresh(
      store,
      nonExpiringStale,
      async (url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        seenAttach.push({ url, auth });
        if (auth === "Bearer sess_stale_1") {
          return new Response(JSON.stringify({ message: "expired" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(BUNDLE_ATTACHMENT), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      { now: () => new Date("2030-06-05T15:00:00.000Z") },
    );
    expect(seenAttach.some((call) => call.url.endsWith("/auth/refresh"))).toBe(false);
    expect(attached.session.token.reveal()).toBe("sess_fresh_2");

    // Also accepts flat `{ accessToken, refreshToken, familyId }` responses on /auth/refresh.
    const flat = await refreshAccountSession(
      "https://omega.test",
      { refreshToken: new RedactedSecret("rt_flat_1", "r"), deviceId },
      async () =>
        new Response(
          JSON.stringify({
            accessToken: "sess_flat_2",
            refreshToken: "rt_flat_2",
            expiresAt: "2030-06-05T18:00:00.000Z",
            deviceId,
            familyId: "fam_flat_9",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      { accountId: "acct-dev", email: "dev@example.test" },
    );
    expect(flat.token.reveal()).toBe("sess_flat_2");
    expect(flat.refreshToken?.reveal()).toBe("rt_flat_2");
    expect(flat.tokenFamilyId).toBe("fam_flat_9");
  });
});
