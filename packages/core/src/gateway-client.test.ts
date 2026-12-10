import { afterEach, describe, expect, it } from "vitest";
import {
  GatewayClientError,
  createGatewayClient,
  maskKnownCredentialValues,
  resetKnownSecretValuesSourcesForTests,
  type GatewayClientFetch
} from "./index.js";

const TEST_KEY = "sk-agentcc-testkey-0123456789abcdef";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

describe("createGatewayClient", () => {
  it("validates URLs strictly: rejects non-loopback http, credentials in URL, query, and fragment", () => {
    expect(() => createGatewayClient({ apiKey: TEST_KEY, baseUrl: "http://gateway.example.com/v1" })).toThrow(GatewayClientError);
    expect(() => createGatewayClient({ apiKey: TEST_KEY, baseUrl: "https://user:pass@gateway.futureagi.com/v1" })).toThrow(GatewayClientError);
    expect(() => createGatewayClient({ apiKey: TEST_KEY, baseUrl: "https://gateway.futureagi.com/v1?foo=bar" })).toThrow(GatewayClientError);
    expect(() => createGatewayClient({ apiKey: TEST_KEY, baseUrl: "https://gateway.futureagi.com/v1#frag" })).toThrow(GatewayClientError);
    expect(() => createGatewayClient({ apiKey: TEST_KEY, baseUrl: "file:///etc/passwd" })).toThrow(GatewayClientError);
    expect(() => createGatewayClient({ apiKey: TEST_KEY, baseUrl: "https://gateway.futureagi.com/v1", controlPlaneUrl: "http://evil.example.com" })).toThrow(GatewayClientError);

    // Loopback http is permitted for local dev/tests.
    const local = createGatewayClient({ apiKey: TEST_KEY, baseUrl: "http://127.0.0.1:8080/v1" });
    expect(local.baseUrl).toBe("http://127.0.0.1:8080/v1");
  });

  it("reads AGENTCC_API_KEY from env, registers it for known-credential masking, and rejects missing keys", () => {
    expect(() => createGatewayClient({ env: {} })).toThrow(GatewayClientError);

    const envKey = "sk-agentcc-env-secret-9876543210abcd";
    const client = createGatewayClient({
      env: { AGENTCC_API_KEY: envKey, AGENTCC_BASE_URL: "http://localhost:9000/v1" }
    });
    expect(client.baseUrl).toBe("http://localhost:9000/v1");
    expect(maskKnownCredentialValues(`leaked: ${envKey}`)).toBe("leaked: [redacted]");
  });

  it("fetches typed key info via GET /v1/key and models via GET /v1/models", async () => {
    const seen: Array<{ url: string; method?: string; auth?: string | null; redirect?: RequestRedirect }> = [];
    const mockFetch: GatewayClientFetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      seen.push({ url, method: init?.method, auth: headers.get("authorization"), redirect: init?.redirect });
      if (url.endsWith("/v1/key")) {
        return jsonResponse({
          id: "key_01",
          name: "prod-agent",
          status: "active",
          expires_at: "2027-01-01T00:00:00Z",
          is_expired: false,
          allowed_models: ["openai/gpt-4o", "mistralai/mistral-large"],
          allowed_providers: ["openai", "mistralai"],
          rate_limits: {
            requests_per_minute: 120,
            tokens_per_minute: 250000,
            max_parallel: 10
          },
          budget: {
            limit: 100,
            spent: 23.5,
            remaining: 76.5,
            period: "monthly",
            currency: "USD"
          }
        });
      }
      if (url.endsWith("/v1/models")) {
        return jsonResponse({
          object: "list",
          data: [
            {
              id: "openai/gpt-4o",
              object: "model",
              owned_by: "openai",
              context_length: 128000,
              pricing: { prompt: "0.0000025", completion: "0.00001" }
            },
            {
              id: "mistralai/mistral-large",
              object: "model",
              owned_by: "mistralai",
              context_length: 128000
            }
          ]
        });
      }
      return jsonResponse({ error: { message: "unexpected" } }, 404);
    };

    const client = createGatewayClient({
      apiKey: TEST_KEY,
      baseUrl: "http://127.0.0.1:8080/v1",
      fetch: mockFetch
    });

    const keyInfo = await client.getKeyInfo();
    expect(keyInfo).toEqual({
      id: "key_01",
      name: "prod-agent",
      status: "active",
      expiresAt: "2027-01-01T00:00:00Z",
      isExpired: false,
      allowedModels: ["openai/gpt-4o", "mistralai/mistral-large"],
      allowedProviders: ["openai", "mistralai"],
      rateLimits: {
        requestsPerMinute: 120,
        tokensPerMinute: 250000,
        maxParallel: 10
      },
      budget: {
        limit: 100,
        spent: 23.5,
        remaining: 76.5,
        period: "monthly",
        currency: "USD"
      }
    });

    const models = await client.listModels();
    expect(models.object).toBe("list");
    expect(models.data).toHaveLength(2);
    expect(models.data[0]).toMatchObject({
      id: "openai/gpt-4o",
      ownedBy: "openai",
      contextLength: 128000
    });
    expect(seen).toEqual([
      { url: "http://127.0.0.1:8080/v1/key", method: "GET", auth: `Bearer ${TEST_KEY}`, redirect: "error" },
      { url: "http://127.0.0.1:8080/v1/models", method: "GET", auth: `Bearer ${TEST_KEY}`, redirect: "error" }
    ]);
  });

  it("supports full batch lifecycle: create, get, list, and cancel", async () => {
    const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
    const mockFetch: GatewayClientFetch = async (url, init) => {
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init?.method, body: parsedBody });
      if (init?.method === "POST" && url === "http://127.0.0.1:8080/v1/batches") {
        return jsonResponse({
          batch_id: "batch_abc123",
          org_id: "org_1",
          key_id: "key_01",
          status: "processing",
          total: 2,
          max_concurrency: 4,
          created_at: "2026-12-01T10:00:00Z"
        }, 202);
      }
      if (init?.method === "GET" && url === "http://127.0.0.1:8080/v1/batches/batch_abc123") {
        return jsonResponse({
          batch_id: "batch_abc123",
          status: "completed",
          total: 2,
          max_concurrency: 4,
          created_at: "2026-12-01T10:00:00Z",
          completed_at: "2026-12-01T10:00:05Z",
          results: [
            { index: 0, status: "success", cost: 0.001, input_tokens: 10, output_tokens: 20, response: { id: "chat_1" } },
            { index: 1, status: "success", cost: 0.002, input_tokens: 15, output_tokens: 25, response: { id: "chat_2" } }
          ],
          summary: {
            total_cost: 0.003,
            total_input_tokens: 25,
            total_output_tokens: 45,
            completed: 2,
            failed: 0,
            cancelled: 0
          }
        });
      }
      if (init?.method === "GET" && url.startsWith("http://127.0.0.1:8080/v1/batches?")) {
        return jsonResponse({
          data: [
            { batch_id: "batch_abc123", status: "completed", total: 2, created_at: "2026-12-01T10:00:00Z" }
          ],
          has_more: false
        });
      }
      if (init?.method === "POST" && url === "http://127.0.0.1:8080/v1/batches/batch_abc123/cancel") {
        return jsonResponse({
          batch_id: "batch_abc123",
          status: "cancelled",
          total: 2,
          created_at: "2026-12-01T10:00:00Z",
          completed_at: "2026-12-01T10:00:02Z"
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = createGatewayClient({
      apiKey: TEST_KEY,
      baseUrl: "http://127.0.0.1:8080",
      fetch: mockFetch
    });

    const created = await client.batches.create({
      requests: [
        { model: "openai/gpt-4o", messages: [{ role: "user", content: "hi 1" }] },
        { model: "openai/gpt-4o", messages: [{ role: "user", content: "hi 2" }] }
      ],
      maxConcurrency: 4
    });
    expect(created).toMatchObject({
      id: "batch_abc123",
      status: "processing",
      total: 2,
      maxConcurrency: 4,
      orgId: "org_1",
      keyId: "key_01"
    });

    const fetched = await client.batches.get("batch_abc123");
    expect(fetched.status).toBe("completed");
    expect(fetched.summary).toEqual({
      totalCost: 0.003,
      totalInputTokens: 25,
      totalOutputTokens: 45,
      completed: 2,
      failed: 0,
      cancelled: 0
    });
    expect(fetched.results).toHaveLength(2);

    const listed = await client.batches.list({ status: "completed", limit: 10 });
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]?.id).toBe("batch_abc123");
    expect(listed.hasMore).toBe(false);

    const cancelled = await client.batches.cancel("batch_abc123");
    expect(cancelled.status).toBe("cancelled");

    expect(requests[0]?.body).toMatchObject({ max_concurrency: 4 });
    expect(requests[2]?.url).toBe("http://127.0.0.1:8080/v1/batches?status=completed&limit=10");

    // Path traversal or empty batch IDs are refused before network.
    await expect(client.batches.get("../admin")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(client.batches.cancel("")).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("mints end-user Hosted Connect links via POST /agentcc/connect-links/", async () => {
    let capturedUrl = "";
    let capturedBody: unknown;
    const mockFetch: GatewayClientFetch = async (url, init) => {
      capturedUrl = url;
      capturedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return jsonResponse({
        link_id: "lnk_01J",
        url: "https://api.futureagi.com/agentcc/hosted-connect/org_1/start/?link=sealed_tok",
        expires_at: "2026-12-01T10:10:00Z"
      }, 201);
    };

    const client = createGatewayClient({
      apiKey: TEST_KEY,
      baseUrl: "https://gateway.futureagi.com/v1",
      fetch: mockFetch
    });

    const link = await client.createConnectLink({
      externalUserId: "end_user_42",
      serverId: "srv_slack",
      returnUrl: "https://app.example.com/integrations/callback",
      successRedirectUri: "https://app.example.com/integrations/done"
    });

    expect(capturedUrl).toBe("https://gateway.futureagi.com/agentcc/connect-links/");
    expect(capturedBody).toEqual({
      external_user_id: "end_user_42",
      server_id: "srv_slack",
      return_url: "https://app.example.com/integrations/callback",
      success_redirect_uri: "https://app.example.com/integrations/done"
    });
    expect(link).toEqual({
      linkId: "lnk_01J",
      url: "https://api.futureagi.com/agentcc/hosted-connect/org_1/start/?link=sealed_tok",
      expiresAt: "2026-12-01T10:10:00Z"
    });

    // Rejects invalid returnUrl schemes before hitting network.
    await expect(
      client.createConnectLink({
        externalUserId: "u1",
        serverId: "srv_1",
        returnUrl: "javascript:alert(1)"
      })
    ).rejects.toMatchObject({ code: "invalid_url" });
  });

  it("maps 401, 403, 404, and 429 into typed GatewayClientError and redacts echoed keys from error bodies and stacks", async () => {
    const encodedKey = encodeURIComponent(TEST_KEY);
    const statuses: Array<{ status: number; expectedCode: string; body: unknown; headers?: Record<string, string> }> = [
      {
        status: 401,
        expectedCode: "unauthorized",
        body: { error: { code: "invalid_api_key", message: `Key ${TEST_KEY} and encoded ${encodedKey} rejected` } }
      },
      {
        status: 403,
        expectedCode: "forbidden",
        body: { error: { code: "key_scope_denied", message: `Denied for ${TEST_KEY}` } }
      },
      {
        status: 404,
        expectedCode: "not_found",
        body: { error: { code: "batch_not_found", message: "Batch not found" } }
      },
      {
        status: 429,
        expectedCode: "rate_limited",
        body: { error: { code: "rate_limit_exceeded", message: `Slow down ${TEST_KEY}` } },
        headers: { "retry-after": "5" }
      }
    ];

    for (const entry of statuses) {
      const client = createGatewayClient({
        apiKey: TEST_KEY,
        baseUrl: "http://127.0.0.1:8080/v1",
        fetch: async () => jsonResponse(entry.body, entry.status, entry.headers)
      });

      let caught: unknown;
      try {
        await client.getKeyInfo();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GatewayClientError);
      const err = caught as GatewayClientError;
      expect(err.code).toBe(entry.expectedCode);
      expect(err.status).toBe(entry.status);
      expect(err.message).not.toContain(TEST_KEY);
      expect(err.message).not.toContain(encodedKey);
      expect(err.stack ?? "").not.toContain(TEST_KEY);
      expect(err.stack ?? "").not.toContain(encodedKey);
      if (entry.status === 429) {
        expect(err.retryAfterMs).toBe(5000);
      }
    }
  });

  it("handles request timeout and caller AbortSignal cleanly", async () => {
    const hangingFetch: GatewayClientFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error(`aborted with leaked key ${TEST_KEY}`));
        });
      });

    const client = createGatewayClient({
      apiKey: TEST_KEY,
      baseUrl: "http://127.0.0.1:8080/v1",
      timeoutMs: 30,
      fetch: hangingFetch
    });

    await expect(client.getKeyInfo()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(GatewayClientError);
      const err = error as GatewayClientError;
      expect(err.code).toBe("timeout");
      expect(err.status).toBe(0);
      expect(err.message).not.toContain(TEST_KEY);
      return true;
    });

    const controller = new AbortController();
    controller.abort();
    await expect(client.listModels({ signal: controller.signal })).rejects.toMatchObject({
      code: "aborted",
      status: 0
    });
  });

  it("resists Object.prototype pollution of apiKey, baseUrl, and controlPlaneUrl", () => {
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto.apiKey = TEST_KEY;
      proto.baseUrl = "http://127.0.0.1:9999/v1";
      proto.AGENTCC_API_KEY = TEST_KEY;
      let caught: unknown;
      try {
        createGatewayClient({ env: {} });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GatewayClientError);
      expect((caught as GatewayClientError).code).toBe("missing_api_key");
    } finally {
      delete proto.apiKey;
      delete proto.baseUrl;
      delete proto.AGENTCC_API_KEY;
    }
  });

  it("supports OpenRouter-style { data } envelope on GET /v1/key, derived budget/expiry, and controlPlaneUrl override", async () => {
    let connectTarget = "";
    const client = createGatewayClient({
      apiKey: TEST_KEY,
      baseUrl: "http://127.0.0.1:8080/v1",
      controlPlaneUrl: "http://127.0.0.1:8000",
      fetch: async (url) => {
        if (url.endsWith("/v1/key")) {
          return jsonResponse({
            data: {
              key_id: "key_or_9",
              label: "expired-key",
              expires_at: "2020-01-01T00:00:00Z",
              limit: 50,
              usage: 12.25
            }
          });
        }
        connectTarget = url;
        return jsonResponse({
          link_id: "lnk_override",
          url: "https://api.futureagi.com/agentcc/hosted-connect/org_1/start/?link=xyz",
          expires_at: "2026-12-01T12:00:00Z"
        }, 201);
      }
    });

    const info = await client.getKeyInfo();
    expect(info.id).toBe("key_or_9");
    expect(info.name).toBe("expired-key");
    expect(info.isExpired).toBe(true);
    expect(info.budget).toEqual({ limit: 50, spent: 12.25, remaining: 37.75 });

    const link = await client.createConnectLink({
      externalUserId: "u_9",
      serverId: "srv_github",
      returnUrl: "https://app.example.com/cb"
    });
    expect(connectTarget).toBe("http://127.0.0.1:8000/agentcc/connect-links/");
    expect(link.linkId).toBe("lnk_override");
  });
});
