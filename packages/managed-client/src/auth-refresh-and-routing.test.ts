import { describe, expect, it, vi } from "vitest";
import {
  OmegaApiError,
  OmegaClient,
  buildOmegaRoutingHeaders,
  isTokenFamilyRevokedError,
  readAuthRefreshFailure,
} from "./index.js";

interface RecordedFetch {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

function mockFetch(handler: (req: RecordedFetch) => Response | Promise<Response>): {
  readonly fetch: typeof fetch;
  readonly calls: RecordedFetch[];
} {
  const calls: RecordedFetch[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const record: RecordedFetch = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}),
    };
    calls.push(record);
    return await handler(record);
  }) as unknown as typeof fetch;
  return { fetch: fn, calls };
}

describe("rotating refresh token & device-bound auth protocol", () => {
  it("rotates single-use refresh tokens without retries, adopts the new bearer, and preserves gatewayJwt metadata", async () => {
    const { fetch, calls } = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            session: {
              token: "sess_rotated_2",
              accountId: "acct_1",
              createdAt: "2030-06-02T00:00:00.000Z",
              expiresAt: "2030-06-02T00:15:00.000Z",
              gatewayJwt: "gw_jwt_short_2",
              gatewayJwtExpiresAt: "2030-06-02T00:10:00.000Z",
              refreshToken: "rt_single_use_2",
              refreshExpiresAt: "2030-07-01T00:00:00.000Z",
              deviceId: "dev_abc12345",
              tokenFamilyId: "fam_1",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const client = new OmegaClient({
      baseUrl: "https://api.omega.test",
      bearer: "sess_old_1",
      fetch,
      maxRetries: 3,
    });

    const rotated = await client.auth.refresh({
      refreshToken: "rt_single_use_1",
      deviceId: "dev_abc12345",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.omega.test/auth/refresh");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers["authorization"]).toBeUndefined();
    expect(calls[0]!.headers["idempotency-key"]).toBeUndefined();
    expect(calls[0]!.body).toEqual({
      refreshToken: "rt_single_use_1",
      deviceId: "dev_abc12345",
    });
    expect(rotated.session.gatewayJwt).toBe("gw_jwt_short_2");
    expect(rotated.session.refreshToken).toBe("rt_single_use_2");
    expect(client.currentBearer()).toBe("sess_rotated_2");
  });

  it("never auto-retries a single-use refresh call on 503", async () => {
    const { fetch, calls } = mockFetch(
      () =>
        new Response(JSON.stringify({ message: "temporary outage" }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "0" },
        }),
    );
    const client = new OmegaClient({ baseUrl: "https://api.omega.test", fetch, maxRetries: 4 });

    await expect(
      client.auth.refresh({ refreshToken: "rt_once", deviceId: "dev_abc12345" }),
    ).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls).toHaveLength(1);
  });

  it("clears the adopted bearer and classifies token_family_revoked / TOKEN_FAMILY_REVOKED reuse revocation", async () => {
    for (const code of ["token_family_revoked", "TOKEN_FAMILY_REVOKED"] as const) {
      const { fetch } = mockFetch(
        () =>
          new Response(
            JSON.stringify({
              error: {
                code,
                message: "Refresh token reuse detected; token family revoked.",
                details: { tokenFamilyId: "fam_9", deviceId: "dev_abc12345" },
              },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
      );
      const client = new OmegaClient({ baseUrl: "https://api.omega.test", fetch });
      client.useBearer("sess_compromised");

      let caught: unknown;
      try {
        await client.auth.refresh({ refreshToken: "rt_replayed", deviceId: "dev_abc12345" });
      } catch (error) {
        caught = error;
      }

      expect(client.currentBearer()).toBeUndefined();
      expect(isTokenFamilyRevokedError(caught)).toBe(true);
      expect(readAuthRefreshFailure(caught)).toEqual({
        status: 401,
        kind: "token_family_revoked",
        code,
        message: "Refresh token reuse detected; token family revoked.",
        familyRevoked: true,
        tokenFamilyId: "fam_9",
        deviceId: "dev_abc12345",
      });
    }
  });

  it("redacts reflected refreshToken and gatewayJwt secrets from OmegaApiError bodies", async () => {
    const secretRefresh = "rt_super_secret_refresh_value";
    const { fetch } = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            code: "token_family_revoked",
            message: `Reused token ${secretRefresh}`,
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    );
    const client = new OmegaClient({ baseUrl: "https://api.omega.test", fetch });

    let caught: unknown;
    try {
      await client.auth.refresh({ refreshToken: secretRefresh, deviceId: "dev_12345678" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OmegaApiError);
    expect((caught as OmegaApiError).message).not.toContain(secretRefresh);
    expect(JSON.stringify((caught as OmegaApiError).body)).not.toContain(secretRefresh);
  });

  it("forwards optional deviceId on verifyEmailCode and exchange while preserving legacy payloads without deviceId", async () => {
    const { fetch, calls } = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            account: { id: "a1", email: "dev@example.test", createdAt: "2030-06-01T00:00:00Z" },
            session: {
              token: "s1",
              accountId: "a1",
              createdAt: "2030-06-01T00:00:00Z",
              expiresAt: "2030-06-02T00:00:00Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const client = new OmegaClient({ baseUrl: "https://api.omega.test", fetch });

    await client.auth.verifyEmailCode({
      email: "dev@example.test",
      code: "123456",
      deviceId: "dev_12345678",
    });
    await client.auth.exchange({ code: "oauth_code_1", deviceId: "dev_12345678" });
    await client.auth.exchange({ code: "oauth_code_2" });

    expect(calls[0]!.body).toEqual({
      email: "dev@example.test",
      code: "123456",
      deviceId: "dev_12345678",
    });
    expect(calls[1]!.body).toEqual({ code: "oauth_code_1", deviceId: "dev_12345678" });
    expect(calls[2]!.body).toEqual({ code: "oauth_code_2" });
  });

  it("rejects empty refreshToken or deviceId before sending a request", async () => {
    const { fetch, calls } = mockFetch(() => new Response("{}", { status: 200 }));
    const client = new OmegaClient({ baseUrl: "https://api.omega.test", fetch });

    await expect(client.auth.refresh({ refreshToken: "   ", deviceId: "dev_1" })).rejects.toThrow(
      /refreshToken/,
    );
    await expect(client.auth.refresh({ refreshToken: "rt_1", deviceId: "" })).rejects.toThrow(
      /deviceId/,
    );
    expect(calls).toHaveLength(0);
  });

  it("extracts familyId on revocation failures and adopts flat accessToken responses", async () => {
    const { fetch: flatFetch } = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            accessToken: "omega_gw_access_flat_2",
            refreshToken: "omega_rt_flat_2",
            familyId: "fam_flat_1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const client = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: flatFetch });
    await client.auth.refresh({ refreshToken: "omega_rt_flat_1", deviceId: "dev_flat_1234" });
    expect(client.currentBearer()).toBe("omega_gw_access_flat_2");

    const failure = readAuthRefreshFailure({
      status: 401,
      body: {
        error: { code: "TOKEN_FAMILY_REVOKED", message: "Refresh token reuse detected." },
        code: "TOKEN_FAMILY_REVOKED",
        familyId: "fam_flat_1",
      },
    });
    expect(failure).toEqual({
      status: 401,
      kind: "token_family_revoked",
      code: "TOKEN_FAMILY_REVOKED",
      message: "Refresh token reuse detected.",
      familyRevoked: true,
      tokenFamilyId: "fam_flat_1",
    });
  });
});

describe("public surface, session affinity, and eval-flex headers on OmegaClient", () => {
  it("attaches X-Omega-Surface, X-Omega-Session-Id, and X-Omega-Eval-Flex cleanly", async () => {
    const { fetch, calls } = mockFetch(
      () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const tuiClient = new OmegaClient({
      baseUrl: "https://api.omega.test",
      surface: "omega_tui",
      sessionId: "sess-tui-42",
      fetch,
    });
    await tuiClient.auth.me();
    expect(calls[0]!.headers["x-omega-surface"]).toBe("omega_tui");
    expect(calls[0]!.headers["x-omega-session-id"]).toBe("sess-tui-42");
    expect(calls[0]!.headers["x-omega-eval-flex"]).toBeUndefined();

    const evalClient = new OmegaClient({
      baseUrl: "https://api.omega.test",
      surface: "omega_eval",
      sessionId: "sess-eval-99",
      evalFlex: true,
      fetch,
    });
    await evalClient.auth.me();
    expect(calls[1]!.headers["x-omega-surface"]).toBe("omega_eval");
    expect(calls[1]!.headers["x-omega-session-id"]).toBe("sess-eval-99");
    expect(calls[1]!.headers["x-omega-eval-flex"]).toBe("1");
  });

  it("refuses X-Omega-Eval-Flex on omega_tui and rejects header-injection characters", async () => {
    expect(() => buildOmegaRoutingHeaders({ surface: "omega_tui", evalFlex: true })).toThrow(
      /X-Omega-Eval-Flex/,
    );
    expect(() => buildOmegaRoutingHeaders({ sessionId: "abc\r\nX-Evil: 1" })).toThrow(/CR, LF/);

    // Client default surface=omega_tui must also reject per-request evalFlex=true.
    const { fetch, calls } = mockFetch(
      () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const tuiClient = new OmegaClient({
      baseUrl: "https://api.omega.test",
      surface: "omega_tui",
      fetch,
    });
    await expect(tuiClient.billing.getBundleStatus("acct_1", { evalFlex: true })).rejects.toThrow(
      /X-Omega-Eval-Flex/,
    );
    expect(calls).toHaveLength(0);

    // Client default evalFlex=true on omega_eval must reject per-request surface=omega_tui unless evalFlex: false.
    const evalClient = new OmegaClient({
      baseUrl: "https://api.omega.test",
      surface: "omega_eval",
      evalFlex: true,
      fetch,
    });
    await expect(
      evalClient.billing.getBundleStatus("acct_1", { surface: "omega_tui" }),
    ).rejects.toThrow(/X-Omega-Eval-Flex/);
    expect(calls).toHaveLength(0);

    await evalClient.billing.getBundleStatus("acct_1", { surface: "omega_tui", evalFlex: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers["x-omega-surface"]).toBe("omega_tui");
    expect(calls[0]!.headers["x-omega-eval-flex"]).toBeUndefined();
  });
});
