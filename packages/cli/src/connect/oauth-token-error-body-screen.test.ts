import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loginMcpServer, refreshMcpServerToken, type McpOAuthProvider } from "../chat/mcp-oauth.js";
import { setMcpToken } from "../chat/mcp-token-store.js";
import { cutForDisplay } from "../display-cut.js";
import { exchangeCodeForTokens, refreshTokens } from "./oauth-flow.js";
import type { ConnectOAuthProviderConfig } from "./providers.js";
import { RedactedSecret } from "./redacted-secret.js";

/**
 * A failed token exchange or refresh must not echo the request's own secret values (authorization code, PKCE verifier,
 * refresh token) back in its thrown message, in any spelling the token endpoint may use: raw, JSON-escaped,
 * percent-encoded, form-encoded, or in another letter case. The documented prefix and status stay.
 *
 * Imports only modules that predate the screen, so each "RED:" case fails by assertion on the unscreened source.
 */

// Realistic long values carrying characters every spelling changes: "/", "+", "=", a space, a quote and a backslash.
const CODE = '4/0AeaYSHB+xQz=kP9"vR2mT7\\wLs cAbD8nFq';
const REFRESH = '1//0gRt+Kp9xQ"z\\Lm=Wv8sNd4 Yh2BqJcE7uT';
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

type Spelling = "raw" | "json-escaped" | "percent" | "form" | "other-case" | "php-json" | "go-json";

function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}
function formEncoded(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}
function spell(value: string, kind: Spelling): string {
  switch (kind) {
    case "raw": return value;
    case "json-escaped": return jsonEscaped(value);
    case "percent": return encodeURIComponent(value);
    case "form": return formEncoded(value);
    case "other-case": return value.toUpperCase() === value ? value.toLowerCase() : value.toUpperCase();
    // PHP json_encode escapes "/" as "\/"; Go's encoding/json escapes "&", "<", ">" (here every non-alphanumeric) as \u00XX.
    case "php-json": return jsonEscaped(value).replaceAll("/", "\\/");
    case "go-json": return value.replace(/[^A-Za-z0-9]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }
}
const SPELLINGS: readonly Spelling[] = ["raw", "json-escaped", "percent", "form", "other-case", "php-json", "go-json"];

/** A token endpoint error body echoing each value in `kind`'s spelling (inside a JSON string, as real servers do). */
function echoBody(values: readonly string[], kind: Spelling): string {
  // The JSON-escaped spelling is what the JSON string itself carries; the others are inserted verbatim.
  const parts = values.map((value) => spell(value, kind));
  return `{"error":"invalid_grant","error_description":"rejected ${parts.join(" and ")}"}`;
}

/** The message carries none of `values` in any spelling, compared case-insensitively. */
function expectNoSpelling(message: string, values: readonly string[]): void {
  const folded = message.toLowerCase();
  for (const value of values) {
    for (const spelling of [value, jsonEscaped(value), encodeURIComponent(value), formEncoded(value), spell(value, "php-json"), spell(value, "go-json")]) {
      expect(folded.includes(spelling.toLowerCase()), `message still carries a spelling of a request secret: ${message}`).toBe(false);
    }
  }
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the token call to fail");
}

/** A token endpoint that records the form it was sent and answers with `respond(form)`. */
function endpoint(respond: (form: URLSearchParams) => Response): { fetch: typeof fetch; forms: URLSearchParams[] } {
  const forms: URLSearchParams[] = [];
  const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body ?? ""));
    forms.push(form);
    return respond(form);
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, forms };
}

const PLAIN_BODY = "invalid_grant: the provided authorization grant is invalid, expired, revoked, or was issued to another client. ".repeat(6);

const OK_TOKENS = { access_token: "access-token-value", refresh_token: "rotated-refresh-value", expires_in: 3600, scope: "mcp.read" };
const okResponse = (): Response =>
  new Response(JSON.stringify(OK_TOKENS), { status: 200, headers: { "content-type": "application/json" } });

describe("mcp-oauth token error bodies", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-token-error-screen-"));
    env = { ...process.env, OMEGA_HOME: home };
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const provider: McpOAuthProvider = {
    authorizeUrl: "https://auth.example.com/authorize",
    tokenUrl: "https://auth.example.com/token",
    clientId: "client-xyz",
    scopes: ["mcp.read"],
    resource: "https://mcp.example.com/"
  };

  const login = (fetchImpl: typeof fetch) =>
    loginMcpServer({ server: "linear", provider, env, paste: true, fetch: fetchImpl, readPaste: async () => CODE });

  const storeRefresh = (refreshToken: string): void => {
    setMcpToken(
      {
        server: "notion",
        binding: {
          resource: new URL(provider.resource!).href,
          issuer: new URL(provider.authorizeUrl).href,
          tokenUrl: new URL(provider.tokenUrl).href,
          clientId: provider.clientId
        },
        accessToken: new RedactedSecret("OLD-ACCESS", "t"),
        refreshToken: new RedactedSecret(refreshToken, "r"),
        tokenUrl: provider.tokenUrl,
        clientId: provider.clientId,
        updatedAt: new Date(0).toISOString(),
        source: "login"
      },
      env
    );
  };

  it.each(SPELLINGS)("RED: exchange error body echoing code and code_verifier (%s) is screened", async (kind) => {
    const { fetch, forms } = endpoint((form) =>
      new Response(echoBody([form.get("code") ?? "", form.get("code_verifier") ?? ""], kind), { status: 400 }));
    const message = await messageOf(login(fetch));
    const verifier = forms[0]!.get("code_verifier")!;
    expect(forms[0]!.get("code")).toBe(CODE);
    expect(verifier.length).toBeGreaterThanOrEqual(20);
    expect(message.startsWith("token exchange failed: 400 ")).toBe(true);
    expectNoSpelling(message, [CODE, verifier]);
  });

  it.each(SPELLINGS)("RED: refresh error body echoing the refresh token (%s) is screened", async (kind) => {
    storeRefresh(REFRESH);
    const { fetch, forms } = endpoint((form) => new Response(echoBody([form.get("refresh_token") ?? ""], kind), { status: 400 }));
    const message = await messageOf(refreshMcpServerToken({ server: "notion", env, fetch }));
    expect(forms[0]!.get("refresh_token")).toBe(REFRESH);
    expect(message.startsWith("token refresh failed: 400 ")).toBe(true);
    expectNoSpelling(message, [REFRESH]);
  });

  it("control: a plain exchange error body passes through, cut to its first 300 characters", async () => {
    const { fetch } = endpoint(() => new Response(PLAIN_BODY, { status: 400 }));
    expect(PLAIN_BODY.length).toBeGreaterThan(300);
    expect(await messageOf(login(fetch))).toBe(`token exchange failed: 400 ${PLAIN_BODY.slice(0, 300)}`);
  });

  it("control: a short plain refresh error body passes through unchanged", async () => {
    storeRefresh(REFRESH);
    const body = '{"error":"invalid_grant","error_description":"refresh token expired"}';
    const { fetch } = endpoint(() => new Response(body, { status: 401 }));
    expect(await messageOf(refreshMcpServerToken({ server: "notion", env, fetch }))).toBe(`token refresh failed: 401 ${body}`);
  });

  it("control: a plain refresh error body longer than 300 characters is cut to its first 300", async () => {
    storeRefresh(REFRESH);
    const { fetch } = endpoint(() => new Response(PLAIN_BODY, { status: 400 }));
    expect(await messageOf(refreshMcpServerToken({ server: "notion", env, fetch }))).toBe(`token refresh failed: 400 ${PLAIN_BODY.slice(0, 300)}`);
  });

  it("control: a successful exchange and refresh are unchanged", async () => {
    const { fetch, forms } = endpoint(okResponse);
    const result = await login(fetch);
    expect(forms[0]!.get("code")).toBe(CODE);
    expect(result.scopes).toEqual(["mcp.read"]);

    storeRefresh(REFRESH);
    const refreshed = await refreshMcpServerToken({ server: "notion", env, fetch });
    expect(forms[1]!.get("refresh_token")).toBe(REFRESH);
    expect(refreshed.record.accessToken.reveal()).toBe("access-token-value");
    expect(refreshed.record.refreshToken!.reveal()).toBe("rotated-refresh-value");
  });
});

describe("oauth-flow token error bodies", () => {
  const PROVIDER: ConnectOAuthProviderConfig = {
    vendor: "anthropic",
    clientId: "omega-test-client",
    authorizeUrl: "https://auth.example.test/oauth/authorize",
    tokenUrl: "https://auth.example.test/oauth/token",
    scopes: ["test:read"],
    confidence: "high"
  };

  const exchange = (fetchImpl: typeof fetch) =>
    exchangeCodeForTokens({
      provider: PROVIDER,
      code: CODE,
      verifier: VERIFIER,
      redirectUri: "http://127.0.0.1:1/callback",
      fetch: fetchImpl,
      now: () => 1_000_000
    });
  const refresh = (fetchImpl: typeof fetch) =>
    refreshTokens({ provider: PROVIDER, refreshToken: REFRESH, fetch: fetchImpl, now: () => 0 });

  it.each(SPELLINGS)("RED: exchange error body echoing code and code_verifier (%s) is screened", async (kind) => {
    const { fetch, forms } = endpoint((form) =>
      new Response(echoBody([form.get("code") ?? "", form.get("code_verifier") ?? ""], kind), { status: 400 }));
    const message = await messageOf(exchange(fetch));
    expect(forms[0]!.get("code")).toBe(CODE);
    expect(forms[0]!.get("code_verifier")).toBe(VERIFIER);
    expect(message.startsWith("token exchange failed: 400 ")).toBe(true);
    expectNoSpelling(message, [CODE, VERIFIER]);
  });

  it.each(SPELLINGS)("RED: refresh error body echoing the refresh token (%s) is screened", async (kind) => {
    const { fetch, forms } = endpoint((form) => new Response(echoBody([form.get("refresh_token") ?? ""], kind), { status: 400 }));
    const message = await messageOf(refresh(fetch));
    expect(forms[0]!.get("refresh_token")).toBe(REFRESH);
    expect(message.startsWith("token refresh failed: 400 ")).toBe(true);
    expectNoSpelling(message, [REFRESH]);
  });

  it("control: a plain exchange error body passes through, cut to 500 characters by the screen, a partial trailing token dropped", async () => {
    const body = PLAIN_BODY.repeat(2);
    expect(body.length).toBeGreaterThan(500);
    const { fetch } = endpoint(() => new Response(body, { status: 400 }));
    const message = await messageOf(exchange(fetch));
    const prefix = "token exchange failed: 400 ";
    expect(message.startsWith(prefix)).toBe(true);
    const shown = message.slice(prefix.length);
    // The screen's own cut at oauth-flow.ts safeText's max of 500 (read through a dynamic import, so the RED cases still
    // fail by assertion on the unscreened source; with a plain body the request's secret values do not change the result).
    const { screenedTokenErrorText } = await import("./token-error-body.js");
    expect(shown).toBe(await screenedTokenErrorText(new Response(body, { status: 400 }), [CODE, VERIFIER], 500));
    // The screen adds no suffix: what is shown is a prefix of the body, at most 500 characters.
    expect(body.startsWith(shown)).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(500);
    // The 500 cut falls inside a token ("invalid"), so the screen shows strictly less than the plain cut, and what it
    // dropped is that token's start: a non-empty run of token characters after a run-ending character.
    const plainCut = cutForDisplay(body, 500);
    expect(plainCut).toBe(body.slice(0, 500));
    expect(/[^\s"'`,;&<>{}[\]()|]/u.test(body.charAt(500))).toBe(true);
    expect(shown.length).toBeLessThan(plainCut.length);
    expect(plainCut.startsWith(shown)).toBe(true);
    const dropped = plainCut.slice(shown.length);
    expect(dropped).toMatch(/^[^\s"'`,;&<>{}[\]()|]+$/u);
    expect(shown).toMatch(/\s$/u);
    const token = /^[^\s"'`,;&<>{}[\]()|]+/u.exec(body.slice(shown.length))![0];
    expect(token.length).toBeGreaterThan(dropped.length);
    expect(token.startsWith(dropped)).toBe(true);
  });

  it("control: a plain refresh error body passes through unchanged", async () => {
    const body = '{"error":"invalid_grant","error_description":"refresh token expired"}';
    const { fetch } = endpoint(() => new Response(body, { status: 401 }));
    expect(await messageOf(refresh(fetch))).toBe(`token refresh failed: 401 ${body}`);
  });

  it("control: a plain refresh error body longer than 500 characters is cut by the screen, a partial trailing token dropped", async () => {
    const body = PLAIN_BODY.repeat(2);
    expect(body.length).toBeGreaterThan(500);
    const { fetch } = endpoint(() => new Response(body, { status: 400 }));
    const message = await messageOf(refresh(fetch));
    const prefix = "token refresh failed: 400 ";
    expect(message.startsWith(prefix)).toBe(true);
    const shown = message.slice(prefix.length);
    // The screen's own cut at oauth-flow.ts safeText's max of 500 (dynamic import, as in the exchange control).
    const { screenedTokenErrorText } = await import("./token-error-body.js");
    expect(shown).toBe(await screenedTokenErrorText(new Response(body, { status: 400 }), [REFRESH], 500));
    // The screen adds no suffix: what is shown is a prefix of the body, at most 500 characters.
    expect(body.startsWith(shown)).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(500);
    // The 500 cut falls inside a token, so the screen shows strictly less than cutForDisplay(body, 500), and what it
    // dropped is that token's start.
    const plainCut = cutForDisplay(body, 500);
    expect(/[^\s"'`,;&<>{}[\]()|]/u.test(body.charAt(500))).toBe(true);
    expect(shown.length).toBeLessThan(plainCut.length);
    expect(plainCut.startsWith(shown)).toBe(true);
    const dropped = plainCut.slice(shown.length);
    expect(dropped).toMatch(/^[^\s"'`,;&<>{}[\]()|]+$/u);
    expect(shown).toMatch(/\s$/u);
    const token = /^[^\s"'`,;&<>{}[\]()|]+/u.exec(body.slice(shown.length))![0];
    expect(token.length).toBeGreaterThan(dropped.length);
    expect(token.startsWith(dropped)).toBe(true);
  });

  it("control: a successful exchange and refresh are unchanged", async () => {
    const { fetch } = endpoint(okResponse);
    const exchanged = await exchange(fetch);
    expect(exchanged.accessToken.reveal()).toBe("access-token-value");
    expect(exchanged.refreshToken?.reveal()).toBe("rotated-refresh-value");
    const refreshed = await refresh(fetch);
    expect(refreshed.accessToken.reveal()).toBe("access-token-value");
  });
});
