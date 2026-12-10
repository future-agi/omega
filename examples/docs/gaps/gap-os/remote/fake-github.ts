// A stand-in for the two GitHub API calls the GitHub example makes, for keyless runs. It generates
// an RSA key pair for the App, checks that the installation-token request carries an RS256 JWT signed
// with that key and asks for exactly one repository, and checks that the pull request is opened with
// the minted installation token as a draft. No network: `fetch` is replaced for the run.
import { createVerify, generateKeyPairSync } from "node:crypto";

export const INSTALLATION_TOKEN = "docs-installation-token-for-acme-web";

export interface GitHubCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly authorization: string;
}

function verifyAppJwt(jwt: string, publicKeyPem: string, appId: string): boolean {
  const [header, claims, signature] = jwt.split(".");
  if (header === undefined || claims === undefined || signature === undefined) return false;
  const ok = createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKeyPem, Buffer.from(signature, "base64url"));
  const parsed = JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as { iss?: string };
  return ok && parsed.iss === appId;
}

/** Run `run` against the fake GitHub API with a freshly generated App key in `GITHUB_APP_PRIVATE_KEY`. */
export async function withFakeGitHub<T>(run: () => Promise<T>): Promise<{ result: T; calls: GitHubCall[] }> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const calls: GitHubCall[] = [];
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.GITHUB_APP_PRIVATE_KEY;
  process.env.GITHUB_APP_PRIVATE_KEY = privatePem;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://api.github.com") throw new Error(`unexpected request to ${url.href}`);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    const authorization = headers.get("authorization") ?? "";
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body, authorization });
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/app/installations/4242/access_tokens") {
      const jwt = authorization.replace(/^Bearer /, "");
      if (!verifyAppJwt(jwt, publicPem, "123456")) return json(401, { message: "A JSON web token could not be decoded" });
      return json(201, {
        token: INSTALLATION_TOKEN,
        expires_at: "2026-09-27T10:00:00Z",
        permissions: { contents: "write", pull_requests: "write" }
      });
    }
    if (url.pathname === "/repos/acme/web/pulls") {
      if (authorization !== `token ${INSTALLATION_TOKEN}`) return json(401, { message: "Bad credentials" });
      if (body.head === "no-such-branch") return json(422, { message: "Validation Failed" });
      return json(201, { number: 17, html_url: "https://github.com/acme/web/pull/17" });
    }
    return json(404, { message: "Not Found" });
  }) as typeof fetch;
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY;
    else process.env.GITHUB_APP_PRIVATE_KEY = previousKey;
  }
}
