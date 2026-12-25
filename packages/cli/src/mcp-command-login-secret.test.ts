import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  refreshMcpServerToken,
  resolveMcpOAuthProvider,
  storedMcpClientSecret,
} from "./chat/mcp-oauth.js";
import { getMcpToken } from "./chat/mcp-token-store.js";
import { mcpCommand } from "./mcp-command.js";

/** `omega mcp login` with an authorization server that gives every registered client its own secret (offline). */

const HOST = "https://tools.example";
type Method = "client_secret_basic" | "client_secret_post";

/** A strict stand-in: the token endpoint takes the secret of the client it registered, sent in the registered way only. */
class SecretServer {
  /** With characters a Basic header has to encode (RFC 6749 section 2.3.1). */
  readonly secrets: string[] = [];
  readonly tokenCalls: { grant: string | null; redirect: string | undefined }[] = [];
  registerStatus = 201;
  expiresAt = 0;
  echo = false;

  /**
   * `unnamed`: gives a secret and names no method anywhere. `none`: a client without a secret.
   * The token endpoint of both reads only `client_id`, from the body.
   */
  constructor(readonly method: Method | "unnamed" | "none") {}

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${HOST}/.well-known/oauth-protected-resource/mcp`)
      return Response.json({ resource: `${HOST}/mcp`, authorization_servers: [HOST] });
    if (url === `${HOST}/.well-known/oauth-authorization-server`)
      return Response.json({
        issuer: HOST,
        authorization_endpoint: `${HOST}/authorize`,
        token_endpoint: `${HOST}/token`,
        registration_endpoint: `${HOST}/register`,
        code_challenge_methods_supported: ["S256"],
        ...(this.method === "unnamed"
          ? {}
          : { token_endpoint_auth_methods_supported: [this.method] }),
      });
    if (url === `${HOST}/register`) {
      if (this.registerStatus !== 201) return new Response("", { status: this.registerStatus });
      this.secrets.push(["made", "up:&", String(this.secrets.length + 1)].join("+"));
      return Response.json(
        {
          client_id: `client ${this.secrets.length}`,
          ...(this.method === "none"
            ? {}
            : { client_secret: this.secrets.at(-1), client_secret_expires_at: this.expiresAt }),
          ...(this.method === "unnamed" ? {} : { token_endpoint_auth_method: this.method }),
        },
        { status: 201 },
      );
    }
    if (url === `${HOST}/token`) {
      const form = new URLSearchParams(String(init?.body));
      const header = new Headers(init?.headers).get("authorization");
      this.tokenCalls.push({ grant: form.get("grant_type"), redirect: init?.redirect });
      const [id, secret] =
        header === null
          ? []
          : Buffer.from(header.replace(/^Basic /, ""), "base64")
              .toString()
              .split(":")
              .map(decodeURIComponent);
      const idOnly = this.method === "unnamed" || this.method === "none";
      const asked = Number((header === null || idOnly ? form.get("client_id") : id)?.slice(7));
      const want = [`client ${asked}`, this.secrets[asked - 1]];
      const sent =
        this.method === "client_secret_basic"
          ? [id, secret]
          : [form.get("client_id"), form.get("client_secret")];
      const twice =
        this.method === "client_secret_basic" ? form.has("client_secret") : header !== null;
      if (this.echo) return new Response(`bad ${header} ${this.secrets.at(-1)}`, { status: 400 });
      const refused = idOnly
        ? form.get("client_id") !== want[0]
        : twice || sent.join() !== want.join();
      if (refused) return Response.json({ error: "invalid_client" }, { status: 401 });
      return Response.json({
        access_token: `access-${this.tokenCalls.length}`,
        refresh_token: `refresh-${this.tokenCalls.length}`,
        expires_in: 3600,
      });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

describe("a server that registers a client with a secret", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let printed: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-secret-"));
    env = { ...process.env, OMEGA_HOME: dir };
    printed = "";
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  const settings = async () =>
    JSON.parse(await readFile(path.join(dir, ".omega", "chat.config.json"), "utf8")).mcpServers[0];

  const mcp = (
    args: string[],
    server?: SecretServer,
    code = "a-code",
    openBrowser: () => void | Promise<void> = () => undefined,
  ) =>
    mcpCommand([...args, "--scope", "project"], {
      env,
      cwd: dir,
      stdout: (text) => {
        printed += text;
      },
      ...(server !== undefined ? { oauthFetch: server.fetch } : {}),
      pickOAuthRedirectUri: async () => "http://127.0.0.1:0/callback",
      openBrowser,
      driveOAuthCallback: (url) => ({
        ...(code !== "" ? { code } : {}),
        state: new URL(url).searchParams.get("state") ?? "",
      }),
    });

  it.each<Method>(["client_secret_basic", "client_secret_post"])(
    "signs in and refreshes with it, and keeps it in the private token store only (%s)",
    async (method) => {
      const server = new SecretServer(method);
      await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
      expect(await mcp(["login", "docs"], server), printed).toBe(0);
      await refreshMcpServerToken({ server: "docs", env, fetch: server.fetch });
      await refreshMcpServerToken({ server: "docs", env, fetch: server.fetch });
      // A redirect must never carry the secret to another address.
      expect(server.tokenCalls).toEqual([
        { grant: "authorization_code", redirect: "manual" },
        { grant: "refresh_token", redirect: "manual" },
        { grant: "refresh_token", redirect: "manual" },
      ]);
      expect(getMcpToken("docs", env)?.accessToken.reveal()).toBe("access-3");

      const secret = server.secrets[0]!;
      const store = path.join(dir, "mcp-tokens.json");
      expect(await readFile(store, "utf8")).toContain(secret);
      if (process.platform !== "win32") expect((await stat(store)).mode & 0o777).toBe(0o600);
      const config = await readFile(path.join(dir, ".omega", "chat.config.json"), "utf8");
      expect(JSON.parse(config).mcpServers[0].oauth).toMatchObject({
        clientId: "client 1",
        clientAuth: method,
      });
      await mcp(["get", "docs", "--json"]);
      await mcp(["list", "--json"]);
      expect(`${config}${printed}${JSON.stringify(getMcpToken("docs", env))}`).not.toContain(
        secret,
      );

      // The next login uses the same client.
      expect(await mcp(["login", "docs"], server), printed).toBe(0);
      expect(server.secrets).toHaveLength(1);
    },
  );

  it("signs in and refreshes with a server that gives a secret but reads only the client id in the body", async () => {
    const server = new SecretServer("unnamed");
    await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
    expect(await mcp(["login", "docs"], server), printed).toBe(0);
    await refreshMcpServerToken({ server: "docs", env, fetch: server.fetch });
    expect(getMcpToken("docs", env)?.accessToken.reveal()).toBe("access-2");
  });

  it.each<[string, (server: SecretServer) => Promise<unknown>]>([
    [
      "a logout",
      async (server) => {
        await mcp(["login", "docs"], server);
        await mcp(["logout", "docs"]);
      },
    ],
    [
      "the secret expired",
      async (server) => {
        server.expiresAt = 1;
        await mcp(["login", "docs"], server);
        server.expiresAt = 0;
      },
    ],
  ])("registers again when the secret is gone: %s", async (_why, before) => {
    const server = new SecretServer("client_secret_post");
    await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
    await before(server);
    expect(server.secrets).toHaveLength(1);

    server.registerStatus = 503;
    printed = "";
    expect(await mcp(["login", "docs"], server)).toBe(2);
    expect(printed).toContain("client registration was refused (503)");
    expect(printed).toContain("Try again: omega mcp login docs");

    server.registerStatus = 201;
    expect(await mcp(["login", "docs"], server), printed).toBe(0);
    expect(server.secrets).toHaveLength(2);
    expect(getMcpToken("docs", env)?.clientId).toBe("client 2");
  });

  it.each([
    ["client id", { clientId: "client 9" }],
    ["token address", { tokenUrl: "https://other.example/token" }],
  ])("never sends the secret for another %s in the settings", async (_what, change) => {
    const server = new SecretServer("client_secret_post");
    await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
    await mcp(["login", "docs"], server);
    const { oauth } = await settings();
    expect(storedMcpClientSecret("docs", oauth, env)?.value.reveal()).toBe(server.secrets[0]);
    expect(storedMcpClientSecret("docs", { ...oauth, ...change }, env)).toBeUndefined();
  });

  it("keeps the settings as they were when the login is not finished", async () => {
    const server = new SecretServer("client_secret_post");
    await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
    const before = await settings();
    expect(await mcp(["login", "docs"], server, "")).toBe(1);
    expect(await settings()).toEqual(before);
    expect(printed).not.toContain("saved to");

    server.expiresAt = 1;
    expect(await mcp(["login", "docs"], server), printed).toBe(0);
    const signedIn = await settings();
    // The secret expired, the token did not: a new login that fails leaves the client of that token in place.
    expect(await mcp(["login", "docs"], server, "")).toBe(1);
    expect(server.secrets).toHaveLength(3);
    expect(await settings()).toEqual(signedIn);
    expect(getMcpToken("docs", env)?.clientId).toBe(signedIn.oauth.clientId);
  });

  it.each<[string, number, string]>([
    ["finished", 0, "a-code"],
    ["was given up", 1, ""],
  ])(
    "names the client it signed in with when a second login %s meanwhile",
    async (_what, exit, code) => {
      const server = new SecretServer("client_secret_basic");
      await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
      const first = mcp(["login", "docs"], server, "a-code", async () => {
        expect(await mcp(["login", "docs"], server, code)).toBe(exit);
        await mcp(["disable", "docs"]);
      });
      expect(await first, printed).toBe(0);
      expect(server.secrets).toHaveLength(2);
      expect(getMcpToken("docs", env)?.clientId).toBe("client 1");
      expect((await settings()).oauth.clientId).toBe("client 1");
      // What was changed in the settings meanwhile is kept.
      expect((await settings()).enabled).toBe(false);
    },
  );

  it.each(["none", "client_secret_post"] as const)(
    "names the client it signed in with when both logins started at the same moment (%s)",
    async (method) => {
      const server = new SecretServer(method);
      await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
      let firstIsRegistered = (): void => undefined;
      const registered = new Promise<void>((resolve) => {
        firstIsRegistered = resolve;
      });
      const late = Object.assign(Object.create(server) as SecretServer, {
        fetch: (async (...call: Parameters<typeof fetch>) => {
          if (String(call[0]).endsWith("/register")) await registered;
          return server.fetch(...call);
        }) as typeof fetch,
      });
      const second = mcp(["login", "docs"], late);
      const first = mcp(["login", "docs"], server, "a-code", async () => {
        firstIsRegistered();
        await second;
      });
      expect(await second, printed).toBe(0);
      expect(await first, printed).toBe(0);
      expect(server.secrets).toHaveLength(2);
      expect((await settings()).oauth.clientId).toBe(getMcpToken("docs", env)?.clientId);
    },
  );

  it.each([
    ["was removed", ["remove", "docs"]],
    ["got another address", ["edit", "docs", "--set", `url=${HOST}/other`]],
  ])("does not use a sign-in to a server that %s meanwhile", async (_what, change) => {
    const server = new SecretServer("client_secret_basic");
    await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
    const login = mcp(["login", "docs"], server, "a-code", async () => {
      expect(await mcp(change), printed).toBe(0);
    });
    expect(await login).toBe(1);
    expect(printed).toContain("Login failed for 'docs': the server was removed or got another");
    expect(printed).not.toContain("logged in");
    expect(getMcpToken("docs", env)).toBeUndefined();
  });

  it("keeps the earlier sign-in and says why when the settings cannot be changed", async () => {
    const server = new SecretServer("client_secret_basic");
    await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
    await mcp(["login", "docs"], server);
    const file = path.join(dir, ".omega", "chat.config.json");
    printed = "";
    const again = mcp(["login", "docs"], server, "a-code", () => writeFile(file, '{ "mine": '));
    expect(await again).toBe(1);
    expect(printed).toContain("Login failed for 'docs': the Omega settings file is not valid JSON");
    expect(printed).not.toContain("logged in");
    expect(getMcpToken("docs", env)?.accessToken.reveal()).toBe("access-1");
    expect(await readFile(file, "utf8")).toBe('{ "mine": ');
  });

  it("brings the secret along for a sign-in from the chat, and names the command when it is gone", async () => {
    const server = new SecretServer("client_secret_basic");
    await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
    await mcp(["login", "docs"], server);
    const entry = await settings();
    const ready = resolveMcpOAuthProvider(entry, env);
    expect(ready.ok && ready.provider.clientSecret?.value.reveal()).toBe(server.secrets[0]);
    await mcp(["logout", "docs"]);
    expect(resolveMcpOAuthProvider(entry, env)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("omega mcp login docs"),
    });
  });

  it("forgets that a client has a secret when another client id takes its place", async () => {
    const server = new SecretServer("client_secret_post");
    const add = ["add", "docs", "--url", `${HOST}/mcp`];
    await mcp(add);
    await mcp(["login", "docs"], server);
    const auth = async () => (await settings()).oauth.clientAuth;
    await mcp(add);
    expect(await auth()).toBe("client_secret_post");
    await mcp([...add, "--oauth-client-id", "own"]);
    expect(await auth()).toBeUndefined();

    await mcp(["edit", "docs", "--set", "oauth.clientAuth=client_secret_post"]);
    await mcp(["edit", "docs", "--set", "oauth.clientId=mine"]);
    expect((await settings()).oauth).toMatchObject({ clientId: "mine" });
    expect(await auth()).toBeUndefined();

    // The server gives no secrets any more, and the same id.
    await mcp(["logout", "docs"]);
    await mcp(["edit", "docs", "--set", "oauth.clientAuth=client_secret_post"]);
    await mcp(["edit", "docs", "--set", "oauth.clientId=client 1"]);
    await mcp(["edit", "docs", "--set", "oauth.clientAuth=client_secret_post"]);
    expect(await mcp(["login", "docs"], new SecretServer("none")), printed).toBe(0);
    expect((await settings()).oauth.clientId).toBe("client 1");
    expect(await auth()).toBeUndefined();
  });

  it.each<Method>(["client_secret_basic", "client_secret_post"])(
    "keeps the mark for a secret (%s), and no secret, when a saved server is copied with add-json",
    async (method) => {
      const oauth = { clientId: "client 1", clientAuth: method };
      const copied = JSON.stringify({ url: `${HOST}/mcp`, oauth: { ...oauth, clientSecret: "x" } });
      await mcp(["add-json", "docs", copied]);
      expect((await settings()).oauth).toEqual(oauth);
    },
  );

  it.each<Method>(["client_secret_basic", "client_secret_post"])(
    "masks the secret in an answer that repeats it (%s)",
    async (method) => {
      const server = new SecretServer(method);
      server.echo = true;
      await mcp(["add", "docs", "--url", `${HOST}/mcp`]);
      expect(await mcp(["login", "docs"], server)).toBe(1);
      expect(printed).toContain("token exchange failed: 400 bad");
      expect(printed).not.toContain(server.secrets[0]);
      const pair = `client%201:${encodeURIComponent(server.secrets[0]!)}`;
      expect(printed).not.toContain(Buffer.from(pair).toString("base64"));

      // The same for a refresh that is refused.
      server.echo = false;
      expect(await mcp(["login", "docs"], server), printed).toBe(0);
      server.echo = true;
      const refused = await refreshMcpServerToken({
        server: "docs",
        env,
        fetch: server.fetch,
      }).then(
        () => "",
        (error: unknown) => String(error),
      );
      expect(refused).toContain("token refresh failed: 400 bad");
      expect(refused).not.toContain(server.secrets[1]);
      const pairNow = `client%202:${encodeURIComponent(server.secrets[1]!)}`;
      expect(refused).not.toContain(Buffer.from(pairNow).toString("base64"));
    },
  );
});
