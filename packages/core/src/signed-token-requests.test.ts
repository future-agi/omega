import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createGitHubAppProvider,
  createGitHubPullRequestPort,
} from "./harness-os/forge/github-app.js";
import { createServiceAccountTokenSource } from "./vertex-auth.js";

/** A signed request for a token goes to the server it was signed for and to no other, whatever that server answers. */
interface StandIn {
  readonly server: Server;
  readonly origin: string;
  readonly seen: { readonly path: string; readonly body: string }[];
}
async function standIn(redirect: (path: string) => string | undefined): Promise<StandIn> {
  const seen: { path: string; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => {
      body += String(part);
    });
    request.on("end", () => {
      const path = request.url ?? "";
      seen.push({ path, body });
      const location = redirect(path);
      response.writeHead(location === undefined ? 200 : 307, {
        "content-type": "application/json",
        connection: "close",
        ...(location === undefined ? {} : { location }),
      });
      response.end(
        JSON.stringify({ access_token: "made-up-access", expires_in: 3600, token: "x" }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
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

/** The key file of a service account, whose token address is the server that is asked. */
const key = () => ({
  client_email: "robot@shop.iam.test",
  private_key: privateKey,
  token_uri: `${asked.origin}/token`,
});

describe("the token of a service-account key", () => {
  it("is asked for at its own address only: the signed request does not follow a redirect to another host", async () => {
    target = `${elsewhere.origin}/taken`;
    const failure = await createServiceAccountTokenSource(key())().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String(failure)).toContain(
      `${asked.origin} redirected the request to ${elsewhere.origin}, so Omega stopped`,
    );
    expect(asked.seen.map(({ body }) => body.includes("assertion="))).toEqual([true]);
    expect(elsewhere.seen).toEqual([]);
  });

  it("follows a redirect on the same host, and is kept for the next call", async () => {
    target = "/moved";
    const account = key();
    expect(await createServiceAccountTokenSource(account)()).toBe("made-up-access");
    expect(await createServiceAccountTokenSource(account)()).toBe("made-up-access");
    expect(asked.seen.map(({ path }) => path)).toEqual(["/token", "/moved"]);
    expect(asked.seen[1]?.body).toBe(asked.seen[0]?.body);
  });
});

describe("the token of a GitHub App", () => {
  const app = () =>
    createGitHubAppProvider({
      apiBaseUrl: asked.origin,
      credentials: { appId: "1", privateKeyPem: privateKey },
      connectedRepos: [{ owner: "shop", repo: "site", installationId: "7" }],
    });

  it("is not taken from another host", async () => {
    target = `${elsewhere.origin}/taken`;
    expect((await app().mintScopedToken({ owner: "shop", repo: "site" })).ok).toBe(false);
    expect(asked.seen.length).toBe(1);
    expect(elsewhere.seen).toEqual([]);
  });

  it("does not open a pull request at another host", async () => {
    target = `${elsewhere.origin}/taken`;
    const provider = {
      ...app(),
      mintScopedToken: async () => ({ ok: true, token: { token: "made-up-token" } }) as never,
    };
    const port = createGitHubPullRequestPort(provider, { apiBaseUrl: asked.origin });
    const target_ = { owner: "shop", repo: "site", title: "t", head: "a", base: "main" };
    expect((await port.openDraftPullRequest(target_ as never)).ok).toBe(false);
    expect(asked.seen.length).toBe(1);
    expect(elsewhere.seen).toEqual([]);
  });

  it("is taken when the host only moved the path", async () => {
    target = "/moved";
    expect((await app().mintScopedToken({ owner: "shop", repo: "site" })).ok).toBe(true);
    expect(elsewhere.seen).toEqual([]);
  });
});
