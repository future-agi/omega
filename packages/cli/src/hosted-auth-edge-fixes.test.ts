import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalizeJsonForPromptCache } from "@omega/model-provider-adapter";
import { formatBundleWindowParts } from "./bundle-status.js";
import { askGatewayForFirst } from "./chat/gateway-first-model.js";
import { saveGatewayAuth } from "./gateway-auth-store.js";
import {
  ensureFreshGatewayAuth,
  fetchGatewayModels,
  logoutGatewaySession,
} from "./gateway-client.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("hosted authUrl/gatewayUrl edge fixes", () => {
  it("fetchGatewayModels falls back to authUrl/v1/models on 404/405 when authUrl !== gatewayUrl", async () => {
    const requested: string[] = [];
    const models = await fetchGatewayModels({
      gatewayUrl: "https://infer.example.com",
      authUrl: "https://auth.example.com/api",
      accessToken: "tok_1",
      env: {},
      fetchImpl: async (input) => {
        const url = String(input);
        requested.push(url);
        if (url.startsWith("https://infer.example.com/")) return json({}, 404);
        return json({ data: [{ id: "openai/gpt-5", provider: "openai" }] });
      },
    });
    expect(requested).toEqual([
      "https://infer.example.com/v1/models",
      "https://auth.example.com/api/v1/models",
    ]);
    expect(models.map((m) => m.id)).toEqual(["openai/gpt-5"]);
  });

  it("askGatewayForFirst refreshes expiring device auth only for matching gatewayUrl", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "omega-first-model-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const env = { ...process.env, HOME: tmp, OMEGA_HOME: tmp };
    saveGatewayAuth(
      {
        authMode: "device",
        gatewayUrl: "https://infer.example.com",
        authUrl: "https://auth.example.com",
        accessToken: "tok_expired",
        refreshToken: "rt_1",
        deviceId: "dev_1",
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
        user: { id: "u1", email: "u@example.com", name: "U1" },
        org: { id: "o1", name: "O1", plan: "pro" },
      },
      env,
    );

    const seen: string[] = [];
    await askGatewayForFirst({
      gatewayUrl: "https://infer.example.com",
      accessToken: "tok_expired",
      env,
      fetchImpl: async (input, init) => {
        const url = String(input);
        seen.push(`${url}|${new Headers(init?.headers).get("authorization") ?? ""}`);
        if (url.endsWith("/v1/auth/token/refresh")) {
          return json({
            accessToken: "tok_fresh",
            refreshToken: "rt_2",
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
          });
        }
        return json({ data: [{ id: "openai/gpt-5", provider: "openai" }] });
      },
    });
    expect(seen.some((s) => s.includes("/v1/auth/token/refresh"))).toBe(true);
    expect(
      seen.some((s) => s.includes("https://infer.example.com/v1/models|Bearer tok_fresh")),
    ).toBe(true);
  });

  it("logoutGatewaySession refreshes once on 401/expiring JWT before calling /v1/auth/logout", async () => {
    const seen: string[] = [];
    const ok = await logoutGatewaySession({
      gatewayUrl: "https://infer.example.com",
      authUrl: "https://auth.example.com",
      accessToken: "tok_expired",
      refreshToken: "rt_old",
      deviceId: "dev_1",
      expiresAt: new Date(Date.now() - 5_000).toISOString(),
      fetchImpl: async (input, init) => {
        const url = String(input);
        seen.push(`${url}|${new Headers(init?.headers).get("authorization") ?? ""}`);
        if (url.endsWith("/v1/auth/token/refresh")) {
          return json({ accessToken: "tok_new", refreshToken: "rt_new" });
        }
        return json({ ok: true });
      },
    });
    expect(ok).toBe(true);
    expect(seen).toEqual([
      "https://auth.example.com/v1/auth/token/refresh|",
      "https://auth.example.com/v1/auth/logout|Bearer tok_new",
    ]);
  });

  it("ensureFreshGatewayAuth ignores cross-origin rotated.authUrl", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "omega-origin-pin-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const env = { ...process.env, HOME: tmp, OMEGA_HOME: tmp };
    const stored = {
      version: 1 as const,
      authMode: "device" as const,
      gatewayUrl: "https://infer.example.com",
      authUrl: "https://auth.example.com",
      accessToken: "tok_old",
      refreshToken: "rt_old",
      deviceId: "dev_1",
      expiresAt: new Date(Date.now() - 5_000).toISOString(),
      savedAt: new Date().toISOString(),
      user: { id: "u1", email: "u@example.com", name: "U1" },
      org: { id: "o1", name: "O1", plan: "pro" },
    };
    const refreshed = await ensureFreshGatewayAuth(stored, {
      env,
      fetchImpl: async () =>
        json({
          accessToken: "tok_new",
          refreshToken: "rt_new",
          authUrl: "https://evil.example.org",
          gatewayUrl: "https://infer.example.com",
        }),
    });
    expect(refreshed.authUrl).toBe("https://auth.example.com");
  });

  it("formatBundleWindowParts omits contradictory $0.00 ratio when usedUsd === 0 and pct > 0", () => {
    const parts = formatBundleWindowParts(
      {
        planTier: "hosted_tier",
        promoActive: false,
        usagePct: 0.4,
        window5hPct: 0.4,
        window5hUsedUsd: 0,
        window5hLimitUsd: 5,
        window5hResetsAt: "2027-01-04T17:00:00.000Z",
        fallbackActive: false,
        modelTierBadges: [],
        zdrVerified: true,
      },
      new Date("2027-01-04T12:00:00.000Z"),
    );
    expect(parts.join(" · ")).toContain("0.4% (5h");
    expect(parts.join(" · ")).not.toContain("$0.00");
  });

  it("canonicalizeJsonForPromptCache preserves constructor and prototype keys safely", () => {
    const canonical = canonicalizeJsonForPromptCache({
      prototype: { type: "string" },
      constructor: { type: "object" },
      a: 1,
    });
    expect(Object.keys(canonical)).toEqual(["a", "constructor", "prototype"]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});
