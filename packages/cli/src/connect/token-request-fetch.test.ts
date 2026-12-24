import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveProviderCredential } from "../auth/keyring.js";
import {
  refreshProviderTokenIfNeeded,
  runStandardDeviceCodeFlow,
  runStandardOAuthPkceFlow,
} from "../auth/oauth.js";
import { loginMcpServer, refreshMcpServerToken } from "../chat/mcp-oauth.js";
import { setMcpToken } from "../chat/mcp-token-store.js";
import {
  exchangeCodeForTokens,
  refreshTokens,
  revokeOAuthToken,
  runDeviceCodeLogin,
} from "./oauth-flow.js";
import type { ConnectOAuthProviderConfig } from "./providers.js";
import { RedactedSecret } from "./redacted-secret.js";
import { exchangeGoogleAdcRefreshToken } from "./vertex-adc.js";

/**
 * The requests of a sign-in carry their secret in the body. Two servers on this machine stand in for a provider and
 * for another host; the runtime's own fetch sends the requests, because it is the one that follows redirects.
 */
interface StandIn {
  readonly server: Server;
  readonly origin: string;
  readonly seen: { readonly path: string; readonly method: string; readonly body: string }[];
}

const ANSWER = {
  access_token: "test-access",
  refresh_token: "test-refresh-next",
  expires_in: 3600,
  device_code: "test-device-code",
  user_code: "TEST-CODE",
  verification_uri: "https://provider.example/device",
  interval: 1,
};

const bodyOf = async (request: IncomingMessage): Promise<string> => {
  let text = "";
  for await (const part of request) text += String(part);
  return text;
};

async function standIn(redirectTo: () => string | undefined): Promise<StandIn> {
  const seen: { path: string; method: string; body: string }[] = [];
  const server = createServer((request, response) => {
    void bodyOf(request).then((body) => {
      seen.push({ path: request.url ?? "", method: request.method ?? "", body });
      const target = request.url === "/token" ? redirectTo() : undefined;
      if (target !== undefined) {
        response.writeHead(307, { location: target, connection: "close" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(JSON.stringify(ANSWER));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

let home = "";
let env: NodeJS.ProcessEnv = {};
let provider: StandIn;
let elsewhere: StandIn;
let target: string | undefined;

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-token-request-"));
  env = { ...process.env, OMEGA_HOME: home };
  provider = await standIn(() => target);
  elsewhere = await standIn(() => undefined);
});
afterEach(async () => {
  for (const { server } of [provider, elsewhere]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(home, { recursive: true, force: true });
});

const now = (): number => 1_700_000_000_000;
const config = (
  origin: string,
  over: Partial<ConnectOAuthProviderConfig> = {},
): ConnectOAuthProviderConfig => ({
  vendor: "openai",
  label: "Test provider",
  clientId: "test-client",
  authorizeUrl: `${origin}/authorize`,
  tokenUrl: `${origin}/token`,
  scopes: ["openid"],
  headlessMode: "device-code",
  defaultFlow: "browser",
  resultAuthMode: "oauth",
  confidence: "high",
  ...over,
});
const mcp = (origin: string) => ({
  authorizeUrl: `${origin}/authorize`,
  tokenUrl: `${origin}/token`,
  clientId: "test-client",
  scopes: ["mcp.read"],
  resource: `${origin}/mcp`,
});

/** Every request of a sign-in: what sends it, and the secret it must not lose to another host. */
const REQUESTS: readonly (readonly [
  name: string,
  secret: string,
  send: (origin: string) => Promise<unknown>,
])[] = [
  [
    "the exchange of a code",
    "test-code",
    (origin) =>
      exchangeCodeForTokens({
        provider: config(origin),
        code: "test-code",
        verifier: "test-verifier",
        redirectUri: "http://127.0.0.1/callback",
        fetch,
        now,
      }),
  ],
  [
    "a refresh",
    "test-refresh",
    (origin) =>
      refreshTokens({ provider: config(origin), refreshToken: "test-refresh", fetch, now }),
  ],
  [
    "a revocation",
    "test-access",
    (origin) =>
      revokeOAuthToken({
        provider: config(origin, { revokeUrl: `${origin}/token` }),
        accessToken: "test-access",
      }),
  ],
  [
    "the start of a device sign-in",
    "test-client",
    (origin) =>
      runDeviceCodeLogin({
        provider: config(origin, {
          deviceAuthorizationUrl: `${origin}/token`,
          deviceTokenUrl: `${origin}/poll`,
        }),
        pollIntervalMs: 1,
      }),
  ],
  [
    "the poll of a device sign-in",
    "test-device-code",
    (origin) =>
      runDeviceCodeLogin({
        provider: config(origin, { deviceAuthorizationUrl: `${origin}/device` }),
        pollIntervalMs: 1,
      }),
  ],
  [
    "the exchange of an MCP server's code",
    "test-code",
    (origin) =>
      loginMcpServer({
        server: "test",
        provider: mcp(origin),
        paste: true,
        env,
        readPaste: async () => "test-code",
      }),
  ],
  [
    "the refresh of an MCP server's token",
    "test-refresh",
    (origin) => {
      const { resource, authorizeUrl, tokenUrl, clientId } = mcp(origin);
      setMcpToken(
        {
          server: "test",
          binding: { resource, issuer: authorizeUrl, tokenUrl, clientId },
          accessToken: new RedactedSecret("test-access-old", "test"),
          refreshToken: new RedactedSecret("test-refresh", "test"),
          tokenUrl,
          clientId,
          updatedAt: new Date(0).toISOString(),
          source: "login",
        },
        env,
      );
      return refreshMcpServerToken({ server: "test", env });
    },
  ],
  [
    "the exchange of a provider account's code",
    "test-code",
    (origin) =>
      runStandardOAuthPkceFlow({
        provider: "openrouter",
        authorizeUrl: `${origin}/authorize`,
        tokenUrl: `${origin}/token`,
        clientId: "test-client",
        env,
        onAuthorizeUrl: async ({ redirectUri, state }) => {
          await (await fetch(`${redirectUri}?code=test-code&state=${state}`)).text();
        },
      }),
  ],
  [
    "the start of a provider account's device sign-in",
    "test-client",
    (origin) =>
      runStandardDeviceCodeFlow({
        provider: "openrouter",
        deviceAuthorizationUrl: `${origin}/token`,
        tokenUrl: `${origin}/poll`,
        clientId: "test-client",
        env,
        pollIntervalMs: 1,
      }),
  ],
  [
    "the poll of a provider account's device sign-in",
    "test-device-code",
    (origin) =>
      runStandardDeviceCodeFlow({
        provider: "openrouter",
        deviceAuthorizationUrl: `${origin}/device`,
        tokenUrl: `${origin}/token`,
        clientId: "test-client",
        env,
        pollIntervalMs: 1,
      }),
  ],
  [
    "the refresh of a provider account",
    "test-refresh",
    (origin) => {
      saveProviderCredential(
        {
          provider: "openrouter",
          authMethod: "oauth_pkce",
          accessToken: "test-access-old",
          refreshToken: "test-refresh",
          tokenEndpoint: `${origin}/token`,
          clientId: "test-client",
        },
        env,
      );
      return refreshProviderTokenIfNeeded({ provider: "openrouter", force: true, env });
    },
  ],
  [
    "the refresh of the gcloud sign-in",
    "test-refresh",
    (origin) =>
      exchangeGoogleAdcRefreshToken({
        credential: {
          type: "authorized_user",
          clientId: "test-client",
          clientSecret: "test-client-secret",
          refreshToken: "test-refresh",
        },
        // Its address is fixed, so the stand-in takes the place of that one address and of no other.
        fetch: ((url: string, init?: RequestInit) =>
          fetch(
            url === "https://oauth2.googleapis.com/token" ? `${origin}/token` : url,
            init,
          )) as typeof fetch,
      }),
  ],
];

describe("a request that carries a sign-in's secret", () => {
  it.each(REQUESTS)(
    "stops when it is redirected to another host: %s",
    async (_name, secret, send) => {
      target = `${elsewhere.origin}/token`;
      const failure = await send(provider.origin).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(elsewhere.seen).toEqual([]);
      expect(String(failure)).toContain(
        `redirected the request to ${elsewhere.origin}, so Omega stopped`,
      );
      expect(String(failure)).not.toContain(secret);
      // The request did go to the provider, with the secret in its body.
      expect(
        provider.seen
          .filter(({ path: asked }) => asked === "/token")
          .map(({ body }) => body.includes(secret)),
      ).toEqual([true]);
    },
  );

  it.each(REQUESTS)(
    "follows a redirect on the provider's own host: %s",
    async (_name, secret, send) => {
      target = "/moved";
      await send(provider.origin);
      const moved = provider.seen.filter(({ path: asked }) => asked === "/moved");
      expect(moved.map(({ method, body }) => [method, body.includes(secret)])).toEqual([
        ["POST", true],
      ]);
      expect(elsewhere.seen).toEqual([]);
    },
  );
});
