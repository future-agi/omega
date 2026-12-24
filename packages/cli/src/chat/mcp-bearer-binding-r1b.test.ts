import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import type { ChatMcpServerConfig } from "./config.js";
import { createChatMcpClient, McpCredentialStoreError, resetMcpLiveGateForTests } from "./mcp-bridge.js";
import { classifyMcpReauth, refreshMcpServerToken, type McpServerOAuthConfig } from "./mcp-oauth.js";
import { createMcpTokenBinding, getMcpBearerToken, getMcpToken, mcpTokenStorePath, setMcpToken } from "./mcp-token-store.js";

// Real bridge, store, HTTP transport and loopback server. No credential-store mocks.
// The fixture retains only boolean header observations, never header/token/body values.
// All synthetic credential values are assembled at runtime, never assertion operands.
const synthetic = (kind: string): string => ["fixture", "r1b", kind, "only"].join("-");
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const nativeFetch = globalThis.fetch;
type OAuthServer = ChatMcpServerConfig & { readonly oauth: McpServerOAuthConfig };

describe("MCP-BEARER-BINDING-R1B", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let fixture: Server | undefined;
  let base: string;
  let reachedMcp: boolean;
  let sawAuthorization: boolean;
  let sawEnvBearer: boolean;
  let reachedRefresh: boolean;
  let unexpectedNetwork: boolean;
  let requireEnvBearer: boolean;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-binding-r1b-"));
    env = { HOME: home, USERPROFILE: home, OMEGA_HOME: home };
    reachedMcp = sawAuthorization = sawEnvBearer = reachedRefresh = unexpectedNetwork = false;
    requireEnvBearer = false;
    resetMcpLiveGateForTests();
    fixture = createServer((request, response) => {
      if (request.url === "/token" && request.method === "POST") {
        reachedRefresh = true;
        request.resume(); // Never collect the refresh credential or echo the request.
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          access_token: synthetic("rotated-access"),
          refresh_token: synthetic("rotated-refresh"),
          expires_in: 3600
        }));
        return;
      }
      if (request.url !== "/mcp" || request.method !== "POST") {
        request.resume();
        response.writeHead(404).end();
        return;
      }
      reachedMcp = true;
      sawAuthorization ||= request.headers.authorization !== undefined;
      const matchedEnv = request.headers.authorization === `Bearer ${synthetic("env-access")}`;
      sawEnvBearer ||= matchedEnv;
      if (requireEnvBearer && !matchedEnv) {
        request.resume();
        response.writeHead(401).end();
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        try {
          const rpc = JSON.parse(body) as { id?: number; method?: string };
          body = "";
          if (rpc.method === "notifications/initialized") {
            response.writeHead(202).end();
            return;
          }
          const result = rpc.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
            : { tools: [{ name: "probe", description: "fixture", inputSchema: { type: "object", properties: {} } }] };
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        } catch {
          response.writeHead(400).end();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      fixture!.once("error", reject);
      fixture!.listen(0, "127.0.0.1", resolve);
    });
    base = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    // Reject any non-fixture destination before real I/O; disable redirect following too.
    vi.stubGlobal("fetch", (async (input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target !== `${base}/mcp` && target !== `${base}/token`) {
        unexpectedNetwork = true;
        throw new Error("FIXTURE: unexpected network target");
      }
      return nativeFetch(input, { ...init, redirect: "error" });
    }) satisfies typeof fetch);
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", platformDescriptor);
    vi.unstubAllGlobals();
    resetMcpLiveGateForTests();
    if (fixture !== undefined) {
      const closing = new Promise<void>((resolve) => { fixture!.close(() => resolve()); });
      fixture.closeAllConnections();
      await closing;
      fixture = undefined;
    }
    await rm(home, { recursive: true, force: true });
  });

  function windows(): void {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
  }

  function oauthServer(): OAuthServer {
    return {
      name: "r1b-oauth", url: `${base}/mcp`,
      oauth: { authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token`, clientId: "fixture-client", scopes: [] }
    };
  }

  async function probe(server: ChatMcpServerConfig) {
    // Observe the real bridge/transport directly: the tool loader's diagnostic
    // fallback reads a different credential store and masks the Windows outcome.
    let client: ReturnType<typeof createChatMcpClient> | undefined;
    try {
      client = createChatMcpClient(server, env);
      const tools = await client.listTools();
      return { imported: tools.length === 1, authorizationRequired: false, storeUnreadable: false };
    } catch (error) {
      return { imported: false, authorizationRequired: classifyMcpReauth(error), storeUnreadable: error instanceof McpCredentialStoreError };
    } finally {
      await client?.close?.();
    }
  }

  it("W1", async () => {
    const server: ChatMcpServerConfig = { name: "r1b-env", url: `${base}/mcp`, authTokenEnv: "R1B_FIXTURE_BEARER" };
    env.R1B_FIXTURE_BEARER = synthetic("env-access");
    requireEnvBearer = true;
    expect(getMcpToken(server.name, env) === undefined, "W1: fixture starts without an OAuth login").toBe(true);
    windows();
    const observed = await probe(server);
    expect.soft(observed.imported, "W1: explicit environment bearer connects on Windows").toBe(true);
    expect.soft(reachedMcp && sawAuthorization && sawEnvBearer, "W1: fixture receives the environment bearer").toBe(true);
    expect(!unexpectedNetwork, "W1: network remains inside the loopback fixture").toBe(true);
  });

  it("W2", async () => {
    const server: ChatMcpServerConfig = { name: "r1b-public", url: `${base}/mcp` };
    expect(getMcpToken(server.name, env) === undefined, "W2: fixture starts without an OAuth login").toBe(true);
    windows();
    const observed = await probe(server);
    expect.soft(observed.imported && reachedMcp, "W2: public HTTP server connects on Windows").toBe(true);
    expect.soft(!sawAuthorization, "W2: public connection sends no authorization").toBe(true);
    expect(!unexpectedNetwork, "W2: network remains inside the loopback fixture").toBe(true);
  });

  it("W3", async () => {
    const server = oauthServer();
    const binding = createMcpTokenBinding(server.url, server.oauth.authorizeUrl, server.oauth.tokenUrl, server.oauth.clientId);
    expect(binding !== undefined, "W3: fixture binding is complete").toBe(true);
    setMcpToken({
      server: server.name, ...(binding !== undefined ? { binding } : {}),
      accessToken: new RedactedSecret(synthetic("stored-access"), "fixture"),
      tokenUrl: server.oauth.tokenUrl!, clientId: server.oauth.clientId!,
      updatedAt: new Date(0).toISOString(), source: "login"
    }, env);
    expect(getMcpBearerToken(server.name, env, binding) === synthetic("stored-access"),
      "W3: real store holds a usable matching fixture login before Windows refusal").toBe(true);
    env.R1B_FIXTURE_BEARER = synthetic("env-access");
    windows();
    const observed = await probe({ ...server, authTokenEnv: "R1B_FIXTURE_BEARER" });
    expect.soft(!sawAuthorization, "W3: Windows never discloses the stored bearer or falls back to the environment").toBe(true);
    expect.soft(observed.storeUnreadable && !observed.imported, "W3: a store that cannot be trusted is named, not reported as a missing sign-in").toBe(true);
    expect(!unexpectedNetwork, "W3: network remains inside the loopback fixture").toBe(true);
  });

  it("L1", async () => {
    const server = oauthServer();
    // Deliberately bypass setMcpToken: it assigns a generation even to an unbound record.
    // This is the real pre-change on-disk shape, not a mocked record or corrupt JSON.
    await writeFile(mcpTokenStorePath(env), JSON.stringify({
      protocol: "omega-mcp-tokens/v1",
      servers: [{
        server: server.name, accessToken: synthetic("legacy-access"), refreshToken: synthetic("legacy-refresh"),
        tokenUrl: server.oauth.tokenUrl, clientId: server.oauth.clientId,
        updatedAt: new Date(0).toISOString(), source: "login"
      }]
    }), { mode: 0o600, flag: "wx" });
    const legacy = getMcpToken(server.name, env);
    expect(legacy !== undefined && legacy.refreshToken !== undefined && legacy.generation === undefined && legacy.binding === undefined,
      "L1: real store decodes the incomplete legacy refresh identity").toBe(true);
    let refused = false;
    let recognized = false;
    try {
      await refreshMcpServerToken({ server: server.name, env });
    } catch (error) {
      refused = true;
      recognized = classifyMcpReauth(error);
    }
    expect.soft(refused, "L1: legacy refresh identity is refused").toBe(true);
    expect.soft(!reachedRefresh, "L1: legacy refresh is refused before any token request").toBe(true);
    expect.soft(recognized, "L1: refusal uses the recognized sign-in-again classification").toBe(true);
    expect(!unexpectedNetwork, "L1: network remains inside the loopback fixture").toBe(true);
  });
});
