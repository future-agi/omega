import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fetchAttachment,
  requestEmailCode,
  signInWithPassword,
  verifyEmailCode,
} from "./account/attach-client.js";
import { fetchUsage, runAttached } from "./account/run-client.js";
import { createCopilotOAuthFetch } from "./connect/copilot-token-exchange.js";
import { createGitLabOAuthFetch } from "./connect/gitlab-token-exchange.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import {
  fetchGatewayCredits,
  fetchGatewayWhoami,
  pollGatewayDeviceAuth,
  refreshGatewayToken,
  startGatewayDeviceAuth,
} from "./gateway-client.js";

/**
 * A sign-in stays with the server it was sent to. Two servers on this machine stand in for that server and for another
 * host; the runtime's own fetch sends the requests, because it is the one that follows redirects.
 */
interface Seen {
  readonly path: string;
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
}
interface StandIn {
  readonly server: Server;
  readonly origin: string;
  readonly seen: Seen[];
}

const SECRET = "made-up-secret-7781";
/** One answer that every client here can read. */
const ANSWER = {
  token: "made-up-session",
  accessToken: "made-up-session",
  account: { id: "acct_1", email: "ann@shop.test" },
  session: { token: "made-up-session" },
  schemaVersion: "1",
  models: [],
  status: "authorization_pending",
  deviceCode: "made-up-device-code",
};

async function standIn(redirect: (path: string) => string | undefined): Promise<StandIn> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => {
      body += String(part);
    });
    request.on("end", () => {
      const path = request.url ?? "";
      seen.push({ path, body, headers: request.headers });
      const location = redirect(path);
      response.writeHead(location === undefined ? 200 : 307, {
        "content-type": "application/json",
        connection: "close",
        ...(location === undefined ? {} : { location }),
      });
      response.end(location === undefined ? JSON.stringify(ANSWER) : "");
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

let asked: StandIn;
let elsewhere: StandIn;
let target = "";
beforeEach(async () => {
  asked = await standIn((path) => (path.startsWith("/moved") ? undefined : target));
  elsewhere = await standIn(() => undefined);
});
afterEach(async () => {
  for (const { server } of [asked, elsewhere]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

const session = new RedactedSecret(SECRET, "test");
const tokenManager = {
  getToken: () => SECRET,
  ensureFresh: async () => undefined,
  refreshOnUnauthorized: async () => false,
};
/** The runtime's own fetch, with the vendor's fixed address led to the stand-in. */
const ledTo = (origin: string) =>
  ((input: string | URL | Request, init?: RequestInit) =>
    fetch(String(input).replace(/^https:\/\/[^/]+/, origin), init)) as typeof fetch;

const REQUESTS: readonly (readonly [string, (origin: string) => Promise<unknown>])[] = [
  ["the account's password", (url) => signInWithPassword(url, "ann@shop.test", SECRET, fetch)],
  ["the account's one-time code", (url) => verifyEmailCode(url, "ann@shop.test", SECRET, fetch)],
  [
    "the question for a one-time code",
    (url) => requestEmailCode(url, `${SECRET}@shop.test`, fetch),
  ],
  ["the account's session", (url) => fetchAttachment(url, session, fetch)],
  ["the account's usage", (url) => fetchUsage(url, session, "acct_1", fetch)],
  ["a run of the account", (url) => runAttached(url, session, { prompt: SECRET }, fetch)],
  [
    "the start of the gateway's device sign-in",
    (url) => startGatewayDeviceAuth({ gatewayUrl: url }),
  ],
  [
    "a question for the gateway's device code",
    (url) => pollGatewayDeviceAuth({ gatewayUrl: url, deviceCode: SECRET }),
  ],
  [
    "the rotation of the gateway's refresh token",
    (url) => refreshGatewayToken({ authUrl: url, refreshToken: SECRET, deviceId: "dev_1" }),
  ],
  ["the gateway's key", (url) => fetchGatewayWhoami({ gatewayUrl: url, accessToken: SECRET })],
  ["the gateway's credits", (url) => fetchGatewayCredits({ gatewayUrl: url, accessToken: SECRET, env: {} })],
  [
    "the exchange of a GitHub token for Copilot",
    (url) =>
      createCopilotOAuthFetch({
        tokenManager,
        baseFetch: ledTo(url),
        compatBaseUrl: `${url}/moved`,
        enterpriseHost: undefined,
        env: {},
      })(`${url}/moved/chat/completions`, { method: "POST", body: "{}" }),
  ],
  [
    "the exchange of a GitLab token",
    (url) =>
      createGitLabOAuthFetch({
        tokenManager,
        baseFetch: fetch,
        compatBaseUrl: `${url}/moved`,
        instanceUrl: url,
      })(`${url}/moved/chat/completions`, { method: "POST", body: "{}" }),
  ],
];

describe("a sign-in at a server that redirects to another host", () => {
  it.each(REQUESTS)("stops, and asks nobody else: %s", async (_name, send) => {
    target = `${elsewhere.origin}/taken`;
    const failure = await send(asked.origin).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(elsewhere.seen).toEqual([]);
    expect(asked.seen.length).toBeGreaterThan(0);
    expect(String(failure)).toContain(
      `redirected the request to ${elsewhere.origin}, so Omega stopped`,
    );
    expect(String(failure)).not.toContain(SECRET);
  });

  it.each(REQUESTS)("goes on when the server only moved the path: %s", async (_name, send) => {
    target = "/moved/here";
    await send(asked.origin).catch(() => undefined);
    const [first, next] = asked.seen;
    expect(next?.path).toBe("/moved/here");
    expect(next?.body).toBe(first?.body);
    expect(next?.headers.authorization).toBe(first?.headers.authorization);
    expect(elsewhere.seen).toEqual([]);
  });
});
