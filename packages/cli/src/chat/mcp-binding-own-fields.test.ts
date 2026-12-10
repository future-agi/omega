/**
 * MCP OAuth reads a credential's binding and a server's url as the object holds them. A stored record has no binding of
 * its own when it predates bindings (a legacy record), and a server entry has no url of its own when it is a stdio
 * server. With `binding` or `url` set on Object.prototype, and no own field of that name:
 *
 * - a legacy credential took the inherited binding when the store decoded it (mcp-token-store.ts `parseTokenRecord`),
 *   so getMcpBearerToken disclosed it and refreshMcpServerToken sent its refresh token;
 * - setMcpToken saved the inherited binding with a record that has none (`nextRecord`, `serializeTokenRecord`);
 * - compareAndSetMcpToken committed a refresh whose expected record is bound against a stored record that is not;
 * - resolveMcpServerBinding bound an entry with no url to the inherited one;
 * - the chat bridge joined a server to a user-config entry of the same name that holds no url, and took its OAuth block
 *   (mcp-bridge.ts `currentMcpOAuthEntry`).
 *
 * Each case runs on a clean Object.prototype first (the control), then under the pollution, and expects the clean
 * outcome again. No network: the token endpoint is a local function that records each call.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { resolveMcpHttpAuthToken } from "./mcp-bridge.js";
import { McpOAuthError, refreshMcpServerToken, resolveMcpServerBinding } from "./mcp-oauth.js";
import { compareAndSetMcpToken, getMcpBearerToken, mcpTokenStorePath, setMcpToken, type McpTokenBinding, type McpTokenRecord } from "./mcp-token-store.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];

const RESOURCE = "https://mcp.example.com/";
const AUTHORIZE_URL = "https://auth.example.com/authorize";
const TOKEN_URL = "https://auth.example.com/token";
const CLIENT_ID = "client-xyz";
/** A complete, canonical binding for the server the legacy record below belongs to. */
const BINDING: McpTokenBinding = Object.freeze({ resource: RESOURCE, issuer: AUTHORIZE_URL, tokenUrl: TOKEN_URL, clientId: CLIENT_ID });

/** A record saved before bindings existed: no binding of its own. */
const legacy = (): McpTokenRecord => ({
  server: "notion",
  accessToken: new RedactedSecret("LEGACY-ACCESS", "t"),
  refreshToken: new RedactedSecret("LEGACY-REFRESH", "r"),
  tokenUrl: TOKEN_URL,
  clientId: CLIENT_ID,
  updatedAt: new Date(0).toISOString(),
  source: "login"
});

describe("MCP OAuth bindings and server urls are read as their own fields", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-own-"));
    env = { ...process.env, OMEGA_HOME: home };
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("a stored credential with no binding of its own is never disclosed, whatever binding Object.prototype holds", async () => {
    setMcpToken(legacy(), env);
    expect(getMcpBearerToken("notion", env, BINDING), CONTROL).toBeUndefined();
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ binding: BINDING }), async () => getMcpBearerToken("notion", env, BINDING)), mode.name).toBeUndefined();
    }
  });

  it("a refresh of a credential with no binding of its own is refused before anything is sent", async () => {
    setMcpToken(legacy(), env);
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ access_token: "NEW-ACCESS", refresh_token: "NEW-REFRESH" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;
    const refresh = async (): Promise<string> => {
      try {
        await refreshMcpServerToken({ server: "notion", env, fetch: fetchImpl });
        return "refreshed";
      } catch (error) {
        return error instanceof McpOAuthError ? `refused ${String(error.status)}` : `error ${String(error)}`;
      }
    };
    expect(await refresh(), CONTROL).toBe("refused 401");
    for (const mode of MODES) expect(await withPollution(mode.options({ binding: BINDING }), refresh), mode.name).toBe("refused 401");
    expect(calls, "no refresh request was sent").toEqual([]);
  });

  it("setMcpToken saves no binding for a record that holds none", async () => {
    const storedBinding = async (): Promise<boolean> => {
      const stored = JSON.parse(await readFile(mcpTokenStorePath(env), "utf8")) as { readonly servers: readonly Record<string, unknown>[] };
      return stored.servers.some((server) => Object.hasOwn(server, "binding"));
    };
    setMcpToken(legacy(), env);
    expect(await storedBinding(), CONTROL).toBe(false);
    for (const mode of MODES) {
      await withPollution(mode.options({ binding: BINDING }), async () => { setMcpToken(legacy(), env); });
      expect(await storedBinding(), mode.name).toBe(false);
    }
  });

  it("a compare-and-set whose expected record is bound never commits over a stored record that is not", async () => {
    const saved = setMcpToken(legacy(), env);
    const next: McpTokenRecord = { ...saved, accessToken: new RedactedSecret("NEXT-ACCESS", "t"), source: "refresh" };
    const expected: McpTokenRecord = { ...saved, binding: BINDING };
    expect(compareAndSetMcpToken(next, expected, env), CONTROL).toEqual({ ok: false, reason: "superseded" });
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ binding: BINDING }), async () => compareAndSetMcpToken(next, expected, env)), mode.name)
        .toEqual({ ok: false, reason: "superseded" });
    }
  });

  it("a server entry with no url of its own has no binding, whatever url Object.prototype holds", async () => {
    const entry = { name: "notion", oauth: { authorizeUrl: AUTHORIZE_URL, tokenUrl: TOKEN_URL, clientId: CLIENT_ID } };
    expect(resolveMcpServerBinding(entry), CONTROL).toBeUndefined();
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ url: RESOURCE }), async () => resolveMcpServerBinding(entry)), mode.name).toBeUndefined();
    }
  });

  it("the bridge never takes the OAuth block of a same-named user entry that holds no url of its own", async () => {
    // A stdio entry named like the HTTP server, with an OAuth block and no url.
    await writeFile(path.join(home, "config.json"), `${JSON.stringify({
      chat: { mcpServers: [{ name: "notion", command: "notion-mcp", oauth: { authorizeUrl: AUTHORIZE_URL, tokenUrl: TOKEN_URL, clientId: CLIENT_ID } }] }
    })}\n`, "utf8");
    const server = { name: "notion", url: RESOURCE };
    const authToken = async (): Promise<string> => {
      try {
        return `token ${String(resolveMcpHttpAuthToken(server, env, () => undefined))}`;
      } catch (error) {
        return error instanceof McpOAuthError ? `refused ${String(error.status)}` : `error ${String(error)}`;
      }
    };
    expect(await authToken(), CONTROL).toBe("token undefined");
    for (const mode of MODES) expect(await withPollution(mode.options({ url: RESOURCE }), authToken), mode.name).toBe("token undefined");
  });
});
