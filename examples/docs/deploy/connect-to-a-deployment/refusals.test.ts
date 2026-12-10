// The refusals the connect page lists: what `connect` refuses before sending anything, and what a request to an
// agent server is refused with, each as a RemoteAgentError whose `code` the page names and whose text never
// carries the token.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { connect, isRemoteAgentError, RemoteAgentError } from "@omega/sdk";

const TOKEN = "test-access-token-1";
const URL_SHOWN = "https://support-bot.deploy.example.com";

/** The codes the page's table lists, in its order. */
export const CODES = ["invalid_token", "invalid_url", "unauthorized", "redirect_refused", "network_error"] as const;

function refusedNow(run: () => unknown): RemoteAgentError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof RemoteAgentError, String(error));
    return error;
  }
  assert.fail("connect() accepted it");
}

async function refused(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RemoteAgentError, String(error));
    return error;
  }
  assert.fail("the request succeeded");
}

/** A loopback server that answers every request with `answer`. */
async function standIn(answer: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => { request.resume(); answer(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

test("connect refuses a token's sha256 digest, an empty token, and a URL with a user name or a query, before sending anything", () => {
  const digest = `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`;
  const withUser = new URL(URL_SHOWN);
  withUser.username = "reader";
  const cases: Array<readonly [() => unknown, string, string]> = [
    [() => connect(URL_SHOWN, { token: digest }), "invalid_token", "the token's sha256 digest"],
    [() => connect(URL_SHOWN, { token: "" }), "invalid_token", "connect() needs { token }"],
    [() => connect(withUser.href, { token: TOKEN }), "invalid_url", "a user name or password"],
    [() => connect(`${URL_SHOWN}/?thread=1`, { token: TOKEN }), "invalid_url", "without a query or fragment"]
  ];
  for (const [run, code, words] of cases) {
    const error = refusedNow(run);
    assert.equal(error.code, code);
    assert.equal(error.status, null);
    assert.ok(error.message.includes(words), error.message);
    assert.ok(isRemoteAgentError(error, code));
  }
});

test("a refused token, a redirect and an unreachable server each fail a request with their code, and no text carries the token", async () => {
  const unauthorized = await standIn((_request, response) => {
    response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    response.end(JSON.stringify({ error: { code: "unauthorized", message: "missing or invalid bearer token" } }));
  });
  const redirecting = await standIn((_request, response) => {
    response.writeHead(307, { location: "https://elsewhere.example.com/studio/v1/info" });
    response.end();
  });
  const closed = await standIn(() => undefined);
  const closedUrl = closed.url;
  await closed.close();
  try {
    // A redirect's status is the 3xx answer's, or null where fetch reports it as an opaque redirect.
    const cases: Array<readonly [string, string, readonly (number | null)[], string]> = [
      [unauthorized.url, "unauthorized", [401], "refused the token"],
      [redirecting.url, "redirect_refused", [307, null], "which this client does not follow"],
      [closedUrl, "network_error", [null], "Could not reach the agent server"]
    ];
    for (const [url, code, statuses, words] of cases) {
      const error = await refused(connect(url, { token: TOKEN }).info());
      assert.equal(error.code, code, error.message);
      assert.ok(statuses.includes(error.status), `${code}: status ${String(error.status)}`);
      assert.ok(error.message.includes(words), error.message);
      assert.ok(!`${error.message}${JSON.stringify(error.details ?? {})}`.includes(TOKEN), error.message);
    }
  } finally {
    await unauthorized.close();
    await redirecting.close();
  }
});

test("the page's table lists these codes, in this order", () => {
  let page = "";
  try { page = readFileSync(new URL("../../../../docs/public-docs/deploy/connect-to-a-deployment.md", import.meta.url), "utf8"); } catch { /* not written yet */ }
  const rows = [...page.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
  assert.deepEqual(rows, [...CODES]);
});
