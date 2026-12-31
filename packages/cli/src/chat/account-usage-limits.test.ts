import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureProviderRateLimitSnapshot, clearProviderRateLimitSnapshots } from "@omega/core";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import {
  __testing,
  fetchAccountUsageLimits,
  formatAccountUsageLimitsText,
} from "./account-usage-limits.js";

describe("account usage limits", () => {
  beforeEach(() => __testing.clearCache());

  it("parses Codex primary and secondary windows and credits", () => {
    const result = __testing.parseCodex(
      {
        plan_type: "pro",
        rate_limit: {
          primary_window: { used_percent: 42, reset_at: 1700000000 },
          secondary_window: { used_percent: "71", reset_at: "2026-12-30T05:30:00Z" },
        },
        credits: { balance: 12.5, unlimited: false },
      },
      "test",
    );
    expect(result).toMatchObject({
      provider: "openai",
      plan: "pro",
      windows: [
        { name: "Session (5h)", usedPercent: 42 },
        { name: "Weekly", usedPercent: 71 },
      ],
      credits: { balance: 12.5 },
    });
  });

  it("parses Anthropic OAuth windows and extra usage without Claude identity", () => {
    const result = __testing.parseAnthropic({
      five_hour: { utilization: 42, resets_at: "2026-12-30T19:58:00Z" },
      seven_day: { utilization: 71, resets_at: "2026-12-31T05:30:00Z" },
      extra_usage: { used_credits: 3, monthly_limit: 10, currency: "USD" },
    });
    expect(result).toMatchObject({
      provider: "anthropic",
      windows: [
        { name: "Session (5h)", usedPercent: 42 },
        { name: "Weekly", usedPercent: 71 },
      ],
      credits: { used: 3, limit: 10, currency: "USD" },
    });
  });

  it("parses OpenRouter credit balance and key reset", () => {
    const result = __testing.parseOpenRouter(
      { total_credits: 100, total_usage: 22, daily_spend: 5, weekly_spend: 20, monthly_spend: 22 },
      { limit: 100, limit_remaining: 78, limit_reset: "2026-12-31T05:30:00Z" },
    );
    expect(result).toMatchObject({
      provider: "openrouter",
      credits: { balance: 78, limit: 100, used: 22 },
      windows: [{ name: "Daily" }, { name: "Weekly" }, { name: "Monthly" }],
    });
    expect(result.windows.every((w) => w.resetAt === "2026-12-31T05:30:00.000Z")).toBe(true);
  });

  it("captures safe response headers and never serializes token", async () => {
    const token = "super-secret-token-value";
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
      expect(new Headers(init?.headers).get("User-Agent")).toBeNull();
      return new Response(
        JSON.stringify({
          plan_type: "pro",
          rate_limit: { primary_window: { used_percent: 1, reset_at: 1700000000 } },
        }),
        {
          status: 200,
          headers: {
            "x-ratelimit-limit-requests": "100",
            "x-ratelimit-remaining-requests": "99",
            "x-ratelimit-reset-requests": "1700000000",
          },
        },
      );
    });
    const result = await fetchAccountUsageLimits({
      provider: "openai",
      token: new RedactedSecret(token, "test"),
      fetch: fetchMock,
      refresh: true,
    });
    expect(result.account.plan).toBe("pro");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(result.rateLimits.buckets[0]).toMatchObject({
      name: "requests",
      limit: 100,
      remaining: 99,
    });
  });

  it("uses wham endpoint and account binding for Codex", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/wham/usage");
      const headers = new Headers(init?.headers);
      expect(headers.get("ChatGPT-Account-Id")).toBe("acct");
      return new Response(JSON.stringify({ plan_type: "plus" }), { status: 200 });
    });
    const result = await fetchAccountUsageLimits({
      provider: "codex",
      accountId: "acct",
      token: "t",
      fetch: fetchMock,
      refresh: true,
    });
    expect(result.account.plan).toBe("plus");
  });

  it("uses api/codex path for non-backend OpenAI base", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      expect(String(url)).toBe("http://127.0.0.1:8787/api/codex/usage");
      return new Response(JSON.stringify({ plan_type: "proxy" }), { status: 200 });
    });
    const result = await fetchAccountUsageLimits({
      provider: "openai",
      baseUrl: "http://127.0.0.1:8787",
      token: "t",
      fetch: fetchMock,
      refresh: true,
    });
    expect(result.account.plan).toBe("proxy");
  });

  it("degrades Anthropic rejection to an honest fallback", async () => {
    const result = await fetchAccountUsageLimits({
      provider: "anthropic",
      token: "t",
      fetch: async () =>
        new Response("forbidden", {
          status: 403,
          headers: {
            "anthropic-ratelimit-requests-limit": "10",
            "anthropic-ratelimit-requests-remaining": "0",
            "retry-after": "2",
          },
        }),
      refresh: true,
    });
    expect(result.account.unavailableReason).toMatch(/HTTP 403/);
    expect(result.rateLimits.buckets[0]).toMatchObject({ limit: 10, remaining: 0 });
  });

  it("skips remote calls in local-only mode", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const result = await fetchAccountUsageLimits({
      provider: "openai",
      env: { OMEGA_LOCAL_ONLY: "1" },
      fetch: fetchMock,
      refresh: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.account.unavailableReason).toMatch(/OMEGA_LOCAL_ONLY/);
  });

  it("caches for 30 seconds and refresh bypasses cache", async () => {
    let now = 1000;
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ plan_type: "p" }), { status: 200 }),
    );
    await fetchAccountUsageLimits({
      provider: "openai",
      token: "t",
      fetch: fetchMock,
      now: () => now,
      refresh: true,
    });
    await fetchAccountUsageLimits({
      provider: "openai",
      token: "t",
      fetch: fetchMock,
      now: () => now,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now += 30_001;
    await fetchAccountUsageLimits({
      provider: "openai",
      token: "t",
      fetch: fetchMock,
      now: () => now,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("interprets relative reset and cooldown headers without leaking values", () => {
    const now = Date.now();
    const result = __testing.parseHeaderRateLimits(
      new Headers({
        "x-ratelimit-limit-requests": "10",
        "x-ratelimit-remaining-requests": "1",
        "x-ratelimit-reset-requests": "60",
        "retry-after": "2",
      }),
      "openai",
    );
    expect(Date.parse(result.buckets[0]?.resetAt ?? "") - now).toBeGreaterThanOrEqual(59_000);
    expect(Date.parse(result.cooldownUntil ?? "") - now).toBeGreaterThanOrEqual(1_000);
  });

  it("formats compact progress bars and unavailable status", () => {
    const text = formatAccountUsageLimitsText({
      account: {
        provider: "openai",
        source: "test",
        windows: [{ name: "Session (5h)", usedPercent: 42, resetAt: "2026-12-30T19:58:00Z" }],
        unavailableReason: "offline",
      },
      rateLimits: { buckets: [] },
      fetchedAt: "2026-12-30T00:00:00Z",
    });
    expect(text).toContain("[████░░░░░░]");
    expect(text).toContain("offline");
  });
});

it("parses unified Anthropic and one-hour provider headers", () => {
  const result = __testing.parseHeaderRateLimits(
    new Headers({
      "anthropic-ratelimit-unified-5h-utilization": "0.42",
      "anthropic-ratelimit-unified-5h-reset": "60",
      "anthropic-ratelimit-unified-7d-utilization": "71",
      "anthropic-ratelimit-unified-7d-reset": "2m",
    }),
    "anthropic",
  );
  expect(result.buckets).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "unified-5h", usedPercent: 42, remaining: 58 }),
      expect.objectContaining({ name: "unified-7d", usedPercent: 71, remaining: 29 }),
    ]),
  );
  const oneHour = __testing.parseHeaderRateLimits(
    new Headers({
      "x-ratelimit-limit-requests-1h": "10",
      "x-ratelimit-remaining-requests-1h": "9",
      "x-ratelimit-reset-requests-1h": "60",
    }),
    "openai",
  );
  expect(oneHour.buckets).toEqual([
    expect.objectContaining({ name: "requests (1h)", limit: 10, remaining: 9 }),
  ]);
});

it("accepts HTTP-date retry-after and nested cooldown bodies", () => {
  const date = new Date(Date.now() + 2_000).toUTCString();
  const result = __testing.parseHeaderRateLimits(new Headers({ "retry-after": date }), "openai");
  expect(Date.parse(result.cooldownUntil ?? "") - Date.now()).toBeGreaterThan(0);
  expect(
    __testing.parseBodyCooldown(
      { error: { details: { resets_in_seconds: 9 } } },
      1_700_000_000_000,
    ),
  ).toBe("2023-11-14T22:13:29.000Z");
});

it("bounds response bodies and aborts stalled upstreams", async () => {
  const oversized = await fetchAccountUsageLimits({
    provider: "openai",
    token: "secret",
    refresh: true,
    fetch: async () =>
      new Response("{}", { status: 200, headers: { "content-length": "2000000" } }),
  });
  expect(oversized.account.unavailableReason).toMatch(/unavailable|failed/i);
  const stalled = await fetchAccountUsageLimits({
    provider: "openai",
    token: "secret",
    refresh: true,
    timeoutMs: 1,
    fetch: (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      }),
  });
  expect(stalled.account.unavailableReason).toContain("timed out");
});

it("never leaks accessToken, refreshToken, apiKey, Authorization, or Cookie in outputs or errors", async () => {
  const accessToken = "atk_super_secret_access_999";
  const refreshToken = "rtk_super_secret_refresh_888";
  const apiKey = "example-fixture-key-777";
  const cookie = "session_cookie_secret_666";
  const secretAuth = `Bearer ${accessToken}`;

  const rejecting = await fetchAccountUsageLimits({
    provider: "anthropic",
    token: new RedactedSecret(accessToken, "test"),
    refresh: true,
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("User-Agent")).toBeNull();
      expect(headers.get("x-app")).toBeNull();
      expect(headers.get("Cookie")).toBeNull();
      expect(headers.get("Authorization")).toBe(secretAuth);
      return new Response(
        JSON.stringify({
          error: { message: `rejected ${accessToken} ${refreshToken} ${apiKey} ${cookie}` },
        }),
        { status: 403 },
      );
    },
  });
  const failing = await fetchAccountUsageLimits({
    provider: "openai",
    token: new RedactedSecret(apiKey, "test"),
    refresh: true,
    fetch: async () => {
      throw new Error(
        `network error Authorization: Bearer ${apiKey} Cookie: ${cookie} refreshToken=${refreshToken}`,
      );
    },
  });
  for (const snapshot of [rejecting, failing]) {
    const serialized = `${JSON.stringify(snapshot)}\n${formatAccountUsageLimitsText(snapshot)}`;
    for (const secret of [accessToken, refreshToken, apiKey, cookie, "Authorization", "Cookie"]) {
      expect(serialized).not.toContain(secret);
    }
  }
});

it("degrades to passively captured @omega/core headers when Anthropic rejects usage without headers", async () => {
  clearProviderRateLimitSnapshots();
  try {
    captureProviderRateLimitSnapshot(
      "anthropic",
      "claude-sonnet-4-5",
      new Response("{}", {
        status: 429,
        headers: {
          "anthropic-ratelimit-requests-limit": "50",
          "anthropic-ratelimit-requests-remaining": "12",
          "anthropic-ratelimit-unified-5h-utilization": "0.64",
          "retry-after": "30",
        },
      }),
      Date.now(),
    );
    const result = await fetchAccountUsageLimits({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      token: "oauth-token",
      refresh: true,
      fetch: async () => new Response("forbidden", { status: 403 }),
    });
    expect(result.account.unavailableReason).toMatch(/HTTP 403/);
    expect(result.rateLimits.buckets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "requests", limit: 50, remaining: 12 }),
        expect.objectContaining({ name: "unified-5h", usedPercent: 64 }),
      ]),
    );
    expect(result.rateLimits.cooldownUntil).toBeDefined();
    const formatted = formatAccountUsageLimitsText(result);
    expect(formatted).toContain("unified-5h: 64% used");
    expect(formatted).toContain("cooldown:");
  } finally {
    clearProviderRateLimitSnapshots();
  }
});

it("skips outbound requests when no credentials exist and formats Anthropic extra_usage credits", async () => {
  const fetchMock = vi.fn<typeof fetch>();
  const noCreds = await fetchAccountUsageLimits({
    provider: "anthropic",
    env: { HOME: "/nonexistent-home-for-test", OMEGA_HOME: "/nonexistent-omega-home" },
    fetch: fetchMock,
    refresh: true,
  });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(noCreds.account.unavailableReason).toMatch(/No credentials configured/);

  const extraText = formatAccountUsageLimitsText({
    account: {
      provider: "anthropic",
      source: "anthropic-oauth",
      windows: [],
      credits: { used: 3, limit: 10, currency: "USD" },
    },
    rateLimits: { buckets: [] },
    fetchedAt: "2026-12-30T00:00:00.000Z",
  });
  expect(extraText).toContain("3/10 USD used");
});

it("verifies Codex wham/usage 5h/7d windows and OpenRouter /credits+/key against a real local HTTP server", async () => {
  const reset5h = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const reset7d = new Date(Date.now() + 48 * 3_600_000).toISOString();
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/backend-api/codex/wham/usage") {
      res.end(
        JSON.stringify({
          plan_type: "pro",
          rate_limit: {
            primary_window: { used_percent: 38, reset_at: reset5h },
            secondary_window: { used_percent: 62, reset_at: reset7d },
          },
          credits: { balance: 15.5, currency: "USD" },
        }),
      );
      return;
    }
    if (req.url === "/api/v1/credits") {
      res.end(JSON.stringify({ data: { total_credits: 50, total_usage: 12.25 } }));
      return;
    }
    if (req.url === "/api/v1/key") {
      res.end(
        JSON.stringify({
          data: {
            limit: 50,
            limit_remaining: 37.75,
            limit_reset: reset7d,
            usage_daily: 4.5,
            usage_weekly: 10,
            usage_monthly: 12.25,
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected tcp address");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const codex = await fetchAccountUsageLimits({
      provider: "codex",
      baseUrl: `${base}/backend-api/codex`,
      token: "stub-codex-token",
      accountId: "acct-stub",
      refresh: true,
    });
    const codexText = formatAccountUsageLimitsText(codex);
    expect(codex.account.plan).toBe("pro");
    expect(codex.account.windows).toHaveLength(2);
    expect(codexText).toContain("Session (5h)");
    expect(codexText).toContain("38% used");
    expect(codexText).toContain("Weekly");
    expect(codexText).toContain("62% used");
    expect(codexText).toContain("resets in");
    expect(codexText).toContain("15.5 USD");
    expect(codex.rateLimits.cooldownUntil).toBeUndefined();
    expect(codexText).not.toContain("cooldown:");

    const openrouter = await fetchAccountUsageLimits({
      provider: "openrouter",
      baseUrl: `${base}/api/v1`,
      token: "stub-or-token",
      refresh: true,
    });
    const openrouterText = formatAccountUsageLimitsText(openrouter);
    expect(openrouter.account.credits).toMatchObject({ balance: 37.75, limit: 50, used: 12.25 });
    expect(openrouter.account.windows.map((w) => w.name)).toEqual(["Daily", "Weekly", "Monthly"]);
    expect(openrouterText).toContain("37.75");
    expect(openrouterText).toContain("Daily");
    expect(openrouterText).toContain("resets in");
    expect(openrouter.rateLimits.cooldownUntil).toBeUndefined();
    expect(openrouterText).not.toContain("cooldown:");
    expect(seen).toEqual(
      expect.arrayContaining([
        "GET /backend-api/codex/wham/usage",
        "GET /api/v1/credits",
        "GET /api/v1/key",
      ]),
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

it("rejects SSRF, metadata, userinfo, query, and invalid-port base URLs before fetch", async () => {
  const fetchMock = vi.fn<typeof fetch>();
  for (const baseUrl of [
    "http://169.254.169.254",
    "http://10.0.0.8",
    "http://attacker.example",
    "http://user:pass@127.0.0.1:bad",
    "http://127.0.0.1:8787/?secret=1",
  ]) {
    const result = await fetchAccountUsageLimits({
      provider: "openai",
      baseUrl,
      token: "secret",
      fetch: fetchMock,
      refresh: true,
    });
    expect(result.account.unavailableReason).toMatch(/invalid URL/);
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it("uses manual redirects, validates Location, and drops bearer credentials on origin changes", async () => {
  const seen: Array<{
    url: string;
    authorization: string | null;
    redirect: RequestRedirect | undefined;
  }> = [];
  const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(url),
      authorization: headers.get("Authorization"),
      redirect: init?.redirect,
    });
    if (seen.length === 1)
      return new Response(null, {
        status: 302,
        headers: { location: "http://localhost:18081/final" },
      });
    return new Response(JSON.stringify({ plan_type: "redirected" }), { status: 200 });
  });
  const result = await fetchAccountUsageLimits({
    provider: "openai",
    baseUrl: "http://localhost:18080",
    token: "redirect-secret",
    fetch: fetchMock,
    refresh: true,
  });
  expect(result.account.plan).toBe("redirected");
  expect(seen).toEqual([
    {
      url: "http://localhost:18080/api/codex/usage",
      authorization: "Bearer redirect-secret",
      redirect: "manual",
    },
    { url: "http://localhost:18081/final", authorization: null, redirect: "manual" },
  ]);

  const blocked = await fetchAccountUsageLimits({
    provider: "openai",
    baseUrl: "http://localhost:18080",
    token: "redirect-secret",
    fetch: async () =>
      new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }),
    refresh: true,
  });
  expect(blocked.account.unavailableReason).toMatch(/invalid redirect/);
});

it("isolates the 30-second cache by credential fingerprint when accounts switch", async () => {
  const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
    const token = new Headers(init?.headers).get("Authorization");
    return new Response(JSON.stringify({ plan_type: token?.endsWith("one") ? "one" : "two" }), {
      status: 200,
    });
  });
  const common = {
    provider: "openai" as const,
    baseUrl: "http://127.0.0.1:8787",
    fetch: fetchMock,
    now: () => 1000,
  };
  const first = await fetchAccountUsageLimits({ ...common, token: "account-one", refresh: true });
  const second = await fetchAccountUsageLimits({ ...common, token: "account-two" });
  expect(first.account.plan).toBe("one");
  expect(second.account.plan).toBe("two");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("bounds malformed cooldowns and clamps negative OpenRouter usage before formatting", () => {
  expect(__testing.parseBodyCooldown({ resets_in_seconds: -1 }, 1_700_000_000_000)).toBeUndefined();
  expect(
    __testing.parseBodyCooldown({ resets_in_seconds: "Infinity" }, 1_700_000_000_000),
  ).toBeUndefined();
  expect(
    __testing.parseBodyCooldown({ resets_in_seconds: "999999999d" }, 1_700_000_000_000),
  ).toBeUndefined();
  let nested: unknown = { resets_in_seconds: 9 };
  for (let i = 0; i < 20; i += 1) nested = { nested };
  expect(__testing.parseBodyCooldown(nested, 1_700_000_000_000)).toBeUndefined();
  const account = __testing.parseOpenRouter(
    {
      total_credits: -10,
      total_usage: -2,
      daily_spend: -3,
      weekly_spend: Number.POSITIVE_INFINITY,
    },
    { limit: -5, limit_remaining: -8 },
  );
  expect(account.credits).toMatchObject({ balance: 0, limit: 0, used: 0 });
  expect(
    account.windows.every(
      (window) => (window.usedPercent ?? 0) >= 0 && (window.usedPercent ?? 0) <= 100,
    ),
  ).toBe(true);
  const text = formatAccountUsageLimitsText({
    account: { ...account, windows: [{ name: "bad", usedPercent: -100 }] },
    rateLimits: { buckets: [] },
    fetchedAt: "2026-12-29T00:00:00Z",
  });
  expect(text).toContain("[░░░░░░░░░░]");
});

it("explains proxy and API-key routes clearly without hitting vendor OAuth endpoints while keeping captured headers", async () => {
  const fetchMock = vi.fn<typeof fetch>();
  clearProviderRateLimitSnapshots();
  captureProviderRateLimitSnapshot(
    "anthropic",
    "claude-sonnet-4-6",
    new Response("", {
      headers: {
        "anthropic-ratelimit-requests-limit": "50",
        "anthropic-ratelimit-requests-remaining": "48",
      },
    }),
  );
  try {
    const viaEnvProxy = await fetchAccountUsageLimits({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" },
      token: "proxy-key",
      fetch: fetchMock,
      refresh: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(viaEnvProxy.account.source).toBe("proxy via 127.0.0.1:8317");
    expect(viaEnvProxy.account.unavailableReason).toContain("127.0.0.1:8317");
    expect(viaEnvProxy.account.unavailableReason).toContain(
      "does not expose vendor OAuth quota windows",
    );
    expect(viaEnvProxy.rateLimits.buckets[0]).toMatchObject({
      name: "requests",
      limit: 50,
      remaining: 48,
    });

    const viaApiKeyCred = await fetchAccountUsageLimits({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      env: {},
      credential: {
        vendor: "anthropic",
        authMode: "apiKey",
        secret: new RedactedSecret("sk-ant-api-test-key", "test"),
        source: "manual",
      },
      fetch: fetchMock,
      refresh: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(viaApiKeyCred.account.source).toBe("anthropic-api-key");
    expect(viaApiKeyCred.account.unavailableReason).toContain(
      "API key authentication does not expose vendor OAuth quota windows",
    );
    expect(viaApiKeyCred.rateLimits.buckets[0]).toMatchObject({
      name: "requests",
      limit: 50,
      remaining: 48,
    });

    const via401Fallback = await fetchAccountUsageLimits({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      env: {},
      token: "non-oauth-proxy-token",
      fetch: async () => new Response("unauthorized", { status: 401 }),
      refresh: true,
    });
    expect(via401Fallback.account.unavailableReason).toContain("HTTP 401");
    expect(via401Fallback.account.unavailableReason).toContain(
      "requires a direct Anthropic OAuth sign-in",
    );
    expect(via401Fallback.rateLimits.buckets[0]).toMatchObject({
      name: "requests",
      limit: 50,
      remaining: 48,
    });
  } finally {
    clearProviderRateLimitSnapshots();
  }
});

describe("R1 usage limits privacy, default provider, and truthful fallback", () => {
  beforeEach(() => __testing.clearCache());

  it("never reads foreign ~/.codex/auth.json or ~/.claude/* when Omega is unsigned", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-r1-foreign-"));
    try {
      mkdirSync(path.join(home, ".codex"), { recursive: true });
      writeFileSync(
        path.join(home, ".codex", "auth.json"),
        JSON.stringify({ tokens: { access_token: "codex-test-token", account_id: "codex-acct" } }),
      );
      writeFileSync(
        path.join(home, ".codex", "config.toml"),
        'model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:9999/v1"\n',
      );
      mkdirSync(path.join(home, ".claude"), { recursive: true });
      writeFileSync(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8888", ANTHROPIC_AUTH_TOKEN: "claude-tok" } }),
      );

      const fetchMock = vi.fn<typeof fetch>();
      const snapshot = await fetchAccountUsageLimits({
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, ".omega", "brain") },
        fetch: fetchMock,
        refresh: true,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(snapshot.account.provider).toBe("unknown");
      expect(snapshot.account.source).toBe("local");
      expect(snapshot.account.unavailableReason).toBe("No account connected. Run omega login.");
      expect(snapshot.account.unavailableReason).not.toContain("Proxy account usage endpoint");
      expect(snapshot.account.unavailableReason).not.toContain("showing captured response-header limits instead");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("respects configured default Anthropic provider even when OpenAI is also saved", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-r1-default-provider-"));
    try {
      const env = { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, ".omega", "brain") };
      const store = new OmegaConnectStore({ env });
      await store.setCredential({
        vendor: "anthropic",
        authMode: "apiKey",
        secret: new RedactedSecret("sk-ant-saved-first", "test"),
        source: "manual",
      });
      await store.setCredential({
        vendor: "openai",
        authMode: "oauth",
        secret: new RedactedSecret("oa-oauth-saved-second", "test"),
        source: "login",
      });
      writeFileSync(
        path.join(home, ".omega", "config.json"),
        JSON.stringify({ backend: "anthropic" }),
      );

      const fetchMock = vi.fn<typeof fetch>();
      const snapshot = await fetchAccountUsageLimits({
        env,
        fetch: fetchMock,
        refresh: true,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(snapshot.account.provider).toBe("anthropic");
      expect(snapshot.account.source).toBe("anthropic-api-key");
      expect(snapshot.account.unavailableReason).toBe(
        "API key authentication does not expose vendor OAuth quota windows.",
      );

      // Also verify chat-model-memory lastVendor overrides hardcoded OpenAI order when config.json has no backend
      writeFileSync(path.join(home, ".omega", "config.json"), JSON.stringify({}));
      writeFileSync(
        path.join(home, ".omega", "chat-model-memory.json"),
        JSON.stringify({ version: 1, lastVendor: "anthropic" }),
      );
      __testing.clearCache();
      const viaLastVendor = await fetchAccountUsageLimits({
        env,
        fetch: fetchMock,
        refresh: true,
      });
      expect(viaLastVendor.account.provider).toBe("anthropic");

      // Also verify pooled accounts in providers.json are honored for the configured provider
      const homePooled = mkdtempSync(path.join(tmpdir(), "omega-r1-pooled-"));
      try {
        const pooledEnv = { HOME: homePooled, OMEGA_HOME: path.join(homePooled, ".omega"), OMEGA_BRAIN_DIR: path.join(homePooled, ".omega", "brain") };
        const providerStore = new OmegaProviderStore({ env: pooledEnv });
        await providerStore.addAccount({
          providerId: "anthropic",
          label: "work-ant",
          authMethod: "api-key",
          material: { kind: "api-key", secret: new RedactedSecret("sk-ant-pooled", "test") },
        });
        await providerStore.addAccount({
          providerId: "openai",
          label: "work-oai",
          authMethod: "api-key",
          material: { kind: "api-key", secret: new RedactedSecret("sk-oai-pooled", "test") },
        });
        writeFileSync(
          path.join(homePooled, ".omega", "config.json"),
          JSON.stringify({ backend: "anthropic" }),
        );
        __testing.clearCache();
        const pooledSnap = await fetchAccountUsageLimits({
          env: pooledEnv,
          fetch: fetchMock,
          refresh: true,
        });
        expect(pooledSnap.account.provider).toBe("anthropic");
        expect(pooledSnap.account.source).toBe("anthropic-api-key");
      } finally {
        rmSync(homePooled, { recursive: true, force: true });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("shows truthful status without false response-header claim when no proxy or headers exist", async () => {
    clearProviderRateLimitSnapshots();
    const home = mkdtempSync(path.join(tmpdir(), "omega-r1-noproxy-"));
    try {
      const fetchMock = vi.fn<typeof fetch>();
      const noLogin = await fetchAccountUsageLimits({
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, ".omega", "brain") },
        fetch: fetchMock,
        refresh: true,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(noLogin.account.source).toBe("local");
      expect(noLogin.account.unavailableReason).toBe("No account connected. Run omega login.");
      expect(noLogin.account.unavailableReason).not.toContain("Proxy account usage endpoint");
      expect(noLogin.account.unavailableReason).not.toContain(
        "showing captured response-header limits instead",
      );

      const envKeyOnly = await fetchAccountUsageLimits({
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, ".omega", "brain"), ANTHROPIC_API_KEY: "sk-ant-env-only" },
        fetch: fetchMock,
        refresh: true,
      });
      expect(envKeyOnly.account.unavailableReason).not.toContain("Proxy account usage endpoint");
      expect(envKeyOnly.account.unavailableReason).not.toContain(
        "showing captured response-header limits instead",
      );

      const anthropicNoCreds = await fetchAccountUsageLimits({
        provider: "anthropic",
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, ".omega", "brain") },
        fetch: fetchMock,
        refresh: true,
      });
      expect(anthropicNoCreds.account.unavailableReason).toBe(
        "No credentials configured for anthropic. Run omega login anthropic.",
      );
      expect(anthropicNoCreds.account.unavailableReason).not.toContain(
        "showing captured response-header limits instead",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
      clearProviderRateLimitSnapshots();
    }
  });
});
