import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OmegaClient,
  type OmegaApiPromise,
  type OmegaRequestInit,
  type OmegaSessionController,
  type OmegaTransport
} from "./client.js";
import { GUEST_AUTH_CLIENT_SURFACE } from "./auth.js";
import { GOVERNANCE_CLIENT_SURFACE } from "./governance.js";
import {
  IDENTITY_CLIENT_SURFACE,
  OmegaIdentityResource,
  type OmegaIdentityConsoleAccess,
  type OmegaIdentityOkResult,
  type OmegaIdentityPasswordForgotResult,
  type OmegaIdentitySessionResult,
  type OmegaIdentitySignUpResult
} from "./identity.js";

const EXPECTED_ROUTES = [
  ["POST", "/auth/signup"],
  ["POST", "/auth/login"],
  ["POST", "/auth/password/forgot"],
  ["POST", "/auth/password/reset"],
  ["POST", "/auth/password/set"],
  ["GET", "/auth/console-access"]
] as const;

function operations(surface: Record<string, Record<string, { readonly method: string; readonly path: string }>>): string[] {
  return Object.values(surface).flatMap((resource) =>
    Object.values(resource).map(({ method, path }) => `${method} ${path}`)
  );
}

function sessionResult(token = "session-token"): OmegaIdentitySessionResult {
  return {
    account: { id: "account-1", email: "human@example.test", createdAt: "2026-07-10T00:00:00.000Z" },
    session: {
      token,
      accountId: "account-1",
      createdAt: "2026-07-10T00:00:00.000Z",
      expiresAt: "2026-07-11T00:00:00.000Z"
    }
  };
}

function recordingDeps(result: unknown = sessionResult()): {
  readonly deps: OmegaTransport & OmegaSessionController;
  readonly calls: OmegaRequestInit[];
  readonly adopted: string[];
} {
  const calls: OmegaRequestInit[] = [];
  const adopted: string[] = [];
  let bearer: string | undefined;
  const deps: OmegaTransport & OmegaSessionController = {
    request<T = unknown>(init: OmegaRequestInit): OmegaApiPromise<T> {
      calls.push(init);
      return Promise.resolve(result as T) as unknown as OmegaApiPromise<T>;
    },
    requestRaw(): Promise<Response> {
      return Promise.resolve(new Response());
    },
    useBearer(token: string): void {
      bearer = token;
      adopted.push(token);
    },
    clearBearer(): void {
      bearer = undefined;
    },
    currentBearer(): string | undefined {
      return bearer;
    },
    apiBaseUrl(): string {
      return "https://identity.example.test";
    }
  };
  return { deps, calls, adopted };
}

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function liveFetchHarness(): { readonly fetch: typeof fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const path = new URL(url).pathname;
    let body: unknown = { ok: true };
    if (path === "/auth/signup") {
      body = {
        ...sessionResult("signup-session"),
        org: {
          id: "org-personal",
          name: "Personal",
          ownerAccountId: "account-1",
          personal: true,
          createdAt: "2026-07-10T00:00:00.000Z"
        }
      };
    } else if (path === "/auth/login") {
      body = sessionResult("login-session");
    } else if (path === "/auth/password/reset") {
      body = sessionResult("reset-session");
    } else if (path === "/auth/console-access") {
      body = { canUseConsole: true, orgId: "org/a b", role: "owner" };
    }
    return new Response(JSON.stringify(body), {
      status: path === "/auth/signup" ? 201 : 200,
      headers: { "content-type": "application/json" }
    });
  }) as unknown as typeof fetch;
  return { fetch: fetchStub, calls };
}

describe("identity SDK surface", () => {
  it("locks exactly the six non-duplicated password identity and console-access operations", () => {
    const actual = Object.values(IDENTITY_CLIENT_SURFACE.identity).map(({ method, path }) => [method, path]);
    expect(actual).toEqual(EXPECTED_ROUTES);
    expect(new Set(actual.map(([method, path]) => `${method} ${path}`)).size).toBe(6);

    const existing = new Set(operations({ ...GUEST_AUTH_CLIENT_SURFACE, ...GOVERNANCE_CLIENT_SURFACE }));
    expect(operations(IDENTITY_CLIENT_SURFACE).filter((operation) => existing.has(operation))).toEqual([]);
    expect(operations(IDENTITY_CLIENT_SURFACE).some((operation) => operation.includes("/oauth/") || operation.includes("callback"))).toBe(false);
  });

  it("publishes concrete default response types", () => {
    const { deps } = recordingDeps();
    const identity = new OmegaIdentityResource(deps);

    expectTypeOf(identity.signUp({ email: "human@example.test", password: "long-password" })).toEqualTypeOf<
      Promise<OmegaIdentitySignUpResult>
    >();
    expectTypeOf(identity.logIn({ email: "human@example.test", password: "long-password" })).toEqualTypeOf<
      Promise<OmegaIdentitySessionResult>
    >();
    expectTypeOf(identity.requestPasswordReset({ email: "human@example.test" })).toEqualTypeOf<
      OmegaApiPromise<OmegaIdentityPasswordForgotResult>
    >();
    expectTypeOf(
      identity.resetPassword({ email: "human@example.test", code: "123456", newPassword: "new-password" })
    ).toEqualTypeOf<Promise<OmegaIdentitySessionResult>>();
    expectTypeOf(identity.setPassword({ newPassword: "new-password" })).toEqualTypeOf<
      OmegaApiPromise<OmegaIdentityOkResult>
    >();
    expectTypeOf(identity.getConsoleAccess()).toEqualTypeOf<OmegaApiPromise<OmegaIdentityConsoleAccess>>();
  });

  it("keeps credentials body-only and propagates every request option", async () => {
    const { deps, calls, adopted } = recordingDeps();
    const identity = new OmegaIdentityResource(deps);
    const signal = new AbortController().signal;
    const options = {
      adopt: false,
      signal,
      idempotencyKey: "identity-once",
      timeout: 4_000,
      maxRetries: 0,
      headers: { "x-omega-trace": "identity-test" }
    } as const;

    await identity.signUp(
      { email: "signup+secret@example.test", password: "signup/password?#", orgName: "Release" },
      options
    );
    await identity.logIn({ email: "login+secret@example.test", password: "login/password?#" }, options);
    await identity.requestPasswordReset({ email: "forgot+secret@example.test" }, options);
    await identity.resetPassword(
      { email: "reset+secret@example.test", code: "reset/code?#", newPassword: "new/password?#" },
      options
    );
    await identity.setPassword({ newPassword: "session/password?#" }, options);
    await identity.getConsoleAccess({ orgId: "org/a b" }, options);

    expect(calls.map(({ method, path }) => [method, path])).toEqual(EXPECTED_ROUTES);
    expect(calls.slice(0, 4).every(({ auth }) => auth === false)).toBe(true);
    expect(calls[4]?.auth).toBeUndefined();
    expect(calls[5]?.auth).toBeUndefined();
    expect(calls[5]?.query).toEqual({ orgId: "org/a b" });
    expect(calls[0]?.body).toEqual({
      email: "signup+secret@example.test",
      password: "signup/password?#",
      orgName: "Release"
    });
    expect(calls[3]?.body).toEqual({
      email: "reset+secret@example.test",
      code: "reset/code?#",
      newPassword: "new/password?#"
    });
    expect(calls[4]?.body).toEqual({ newPassword: "session/password?#" });
    expect(calls.every(({ signal: actual }) => actual === signal)).toBe(true);
    expect(calls.every(({ idempotencyKey }) => idempotencyKey === "identity-once")).toBe(true);
    expect(calls.every(({ timeout }) => timeout === 4_000)).toBe(true);
    expect(calls.every(({ maxRetries }) => maxRetries === 0)).toBe(true);
    expect(calls.every(({ headers }) => headers?.["x-omega-trace"] === "identity-test")).toBe(true);
    expect(adopted).toEqual([]);

    const credentials = [
      "signup+secret@example.test",
      "signup/password?#",
      "login+secret@example.test",
      "login/password?#",
      "forgot+secret@example.test",
      "reset+secret@example.test",
      "reset/code?#",
      "new/password?#",
      "session/password?#"
    ];
    for (const call of calls.slice(0, 5)) {
      expect(call.query).toBeUndefined();
      for (const credential of credentials) {
        expect(call.path).not.toContain(credential);
        expect(call.path).not.toContain(encodeURIComponent(credential));
      }
    }
  });

  it("suppresses bearers on public calls, adopts issued sessions, and encodes the console org query", async () => {
    const { fetch, calls } = liveFetchHarness();
    const client = new OmegaClient({
      baseUrl: "https://identity.example.test",
      apiKey: "constructor-api-key",
      fetch,
      maxRetries: 0
    });
    const identity = new OmegaIdentityResource(client);

    await identity.signUp({ email: "human+signup@example.test", password: "signup-secret" });
    expect(client.currentBearer()).toBe("signup-session");
    await identity.requestPasswordReset({ email: "human+signup@example.test" });
    await identity.setPassword({ newPassword: "session-only-secret" });
    await identity.logIn(
      { email: "human+signup@example.test", password: "login-secret" },
      { adopt: false }
    );
    expect(client.currentBearer()).toBe("signup-session");
    await identity.resetPassword({
      email: "human+signup@example.test",
      code: "reset-code-secret",
      newPassword: "reset-password-secret"
    });
    expect(client.currentBearer()).toBe("reset-session");
    await identity.getConsoleAccess(
      { orgId: "org/a b" },
      { maxRetries: 0, headers: { "x-omega-trace": "console-access" } }
    );

    expect(calls.map(({ url }) => url)).toEqual([
      "https://identity.example.test/auth/signup",
      "https://identity.example.test/auth/password/forgot",
      "https://identity.example.test/auth/password/set",
      "https://identity.example.test/auth/login",
      "https://identity.example.test/auth/password/reset",
      "https://identity.example.test/auth/console-access?orgId=org%2Fa%20b"
    ]);
    expect(calls.map(({ init }) => new Headers(init.headers).get("authorization"))).toEqual([
      null,
      null,
      "Bearer signup-session",
      null,
      null,
      "Bearer reset-session"
    ]);
    expect(new Headers(calls[5]?.init.headers).get("x-omega-trace")).toBe("console-access");

    const publicCalls = [calls[0], calls[1], calls[3], calls[4]];
    const secrets = [
      "human+signup@example.test",
      "signup-secret",
      "login-secret",
      "reset-code-secret",
      "reset-password-secret"
    ];
    for (const call of publicCalls) {
      expect(call).toBeDefined();
      for (const secret of secrets) {
        expect(call!.url).not.toContain(secret);
        expect(call!.url).not.toContain(encodeURIComponent(secret));
      }
    }
  });
});
