import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand } from "../mcp-command.js";
import { getMcpToken } from "./mcp-token-store.js";

/**
 * Runs the "Sign in with OAuth" commands on docs/public-docs/integrations/tools/mcp-options.md, read from the
 * page, with no network beyond loopback: the vendor's authorize step is a real HTTP request to the
 * CLI's own loopback listener (what the browser does after the vendor redirects), and the token
 * endpoint is a fake `oauthFetch`. It checks what the page and the connector catalog's OAuth recipes
 * claim: a client id the user registered, a redirect pinned with `--oauth-redirect` that the CLI
 * really listens on and sends unchanged, PKCE, and no client secret. The login binds the pinned
 * loopback port (127.0.0.1:47318) for the length of the exchange, so a process already holding that
 * port fails this test with EADDRINUSE, as it would fail a user's login.
 */

const PAGE = fileURLToPath(new URL("../../../../docs/public-docs/integrations/tools/mcp-options.md", import.meta.url));
const MARKER = "<!-- verified-by: packages/cli/src/chat/mcp-oauth-docs.test.ts -->";
const AUTHORIZE = "https://auth.example.test/authorize";
const TOKEN = "https://auth.example.test/token";
const CLIENT = "client-registered-with-the-vendor";

/** The commands of the block the marker names, with the page's placeholders filled in. */
function documentedCommands(): string[][] {
  const lines = readFileSync(PAGE, "utf8").split("\n");
  const at = lines.findIndex((line) => line.trim() === MARKER);
  expect(at, "the page marks the block with this test").toBeGreaterThan(-1);
  expect(lines[at + 1]).toBe("```bash");
  const end = lines.indexOf("```", at + 2);
  const filled = lines
    .slice(at + 2, end)
    .map((line) => line.replace("<URL>", AUTHORIZE).replace("<URL>", TOKEN).replace("<ID>", CLIENT));
  for (const line of filled) expect(line, "every placeholder is filled").not.toMatch(/[<>]/);
  return filled.map((line) => {
    const words = line.split(" ");
    expect(words.slice(0, 2)).toEqual(["omega", "mcp"]);
    return words.slice(2);
  });
}

describe("docs: Sign in with OAuth (integrations/tools/mcp-options.md)", () => {
  let home: string;
  let dir: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-oauth-docs-home-"));
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-oauth-docs-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });

  it("add, login and logout run as written: pinned redirect, PKCE, the registered client id and no client secret", async () => {
    const commands = documentedCommands();
    expect(commands.map((args) => args[0])).toEqual(["add", "login", "logout"]);
    const add = commands[0]!;
    const pinned = add[add.indexOf("--oauth-redirect") + 1];
    expect(pinned).toBe("http://127.0.0.1:47318/callback");

    const out: string[] = [];
    const callbacks: { authorizeUrl: string; status: Promise<number> }[] = [];
    const tokenRequests: { url: string; body: URLSearchParams }[] = [];
    const env = { ...process.env, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const io = {
      cwd: dir,
      env,
      stdout: (text: string) => out.push(text),
      // The browser after the vendor's consent screen: a GET of the redirect URL the authorize URL
      // names, with the code and the state. It is sent on the next macrotask, once the CLI is
      // listening for it, to whatever port the redirect URL names; nothing else answers there.
      openBrowser: (authorizeUrl: string) => {
        const authorize = new URL(authorizeUrl);
        const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
        callback.searchParams.set("code", "CODE-1");
        callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
        const status = new Promise<number>((resolve, reject) => {
          setTimeout(() => {
            fetch(callback).then((response) => resolve(response.status), reject);
          }, 0);
        });
        callbacks.push({ authorizeUrl, status });
      },
      oauthFetch: (async (url: string | URL, init?: RequestInit) => {
        tokenRequests.push({ url: String(url), body: new URLSearchParams(String(init?.body ?? "")) });
        return new Response(JSON.stringify({ access_token: "ACCESS-1", refresh_token: "REFRESH-1", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as unknown as typeof fetch
    };

    for (const args of commands) {
      const code = await mcpCommand(args, io);
      expect(code, `omega mcp ${args.join(" ")}\n${out.join("")}`).toBe(0);
      if (args[0] === "login") expect(getMcpToken("airtable", env)?.accessToken.reveal()).toBe("ACCESS-1");
    }

    expect(callbacks).toHaveLength(1);
    const callback = callbacks[0]!;
    expect(await callback.status, "the CLI's listener on the pinned port answered the callback").toBe(200);
    const authorize = new URL(callback.authorizeUrl);
    expect(`${authorize.origin}${authorize.pathname}`).toBe(AUTHORIZE);
    expect(authorize.searchParams.get("client_id")).toBe(CLIENT);
    expect(authorize.searchParams.get("redirect_uri")).toBe(pinned);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("code_challenge")).toBeTruthy();
    expect(authorize.searchParams.get("scope"), "the one scope the page passes, as given").toBe("data.records:read");

    expect(tokenRequests).toHaveLength(1);
    const tokenRequest = tokenRequests[0]!;
    expect(tokenRequest.url).toBe(TOKEN);
    const body = tokenRequest.body;
    expect(body.get("client_id")).toBe(CLIENT);
    expect(body.get("redirect_uri")).toBe(pinned);
    expect(body.get("code"), "the code the listener received is the one exchanged").toBe("CODE-1");
    expect(body.get("code_verifier")).toBeTruthy();
    expect(body.has("client_secret"), "the CLI is a public client: it sends no secret").toBe(false);

    expect(getMcpToken("airtable", env), "logout deleted the stored token").toBeUndefined();
  });
});
