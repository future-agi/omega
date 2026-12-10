import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { pickChatConfig } from "./config.js";
import { resolveMcpHttpAuthToken } from "./mcp-bridge.js";
import {
  classifyMcpReauth, loginMcpServer, logoutMcpServer, McpRefreshSupersededError,
  refreshMcpServerToken, resolveMcpServerBinding
} from "./mcp-oauth.js";
import {
  canonicalMcpResource, createMcpTokenBinding, getMcpBearerToken, getMcpToken,
  loadMcpOAuthReceipts, loadMcpTokens, mcpTokenStorePath, setMcpToken,
  type McpTokenBinding, type McpTokenRecord
} from "./mcp-token-store.js";
import { PrivateFileWriteError } from "./private-file-write.js";

const value = (id: string): string => ["fixture", id, "private", "only"].join("-");
const fixedTime = 1_800_000_000_000;
const provider = () => ({
  authorizeUrl: "http://127.0.0.1:43103/tenant/a/authorize",
  tokenUrl: "http://127.0.0.1:43103/tenant/a/token",
  clientId: "fixture-client", scopes: [] as string[], resource: "http://127.0.0.1:43101/mcp/a"
});
const response = (id: string): Response => new Response(JSON.stringify({
  access_token: value(id), refresh_token: value(`${id}-refresh`), expires_in: 3600
}), { status: 200, headers: { "content-type": "application/json" } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("MCP-BEARER-STORE", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-mcp-binding-store-"));
    env = { HOME: home, USERPROFILE: home, OMEGA_HOME: home };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function binding(): McpTokenBinding {
    const p = provider();
    const result = createMcpTokenBinding(p.resource, p.authorizeUrl, p.tokenUrl, p.clientId);
    if (result === undefined) throw new Error("SETUP: binding unavailable");
    return result;
  }
  function record(id: string, overrides: Partial<McpTokenRecord> = {}): McpTokenRecord {
    const p = provider();
    return {
      server: "café", binding: binding(), accessToken: new RedactedSecret(value(id), "fixture"),
      refreshToken: new RedactedSecret(value(`${id}-refresh`), "fixture"), tokenUrl: p.tokenUrl,
      clientId: p.clientId, updatedAt: new Date(fixedTime).toISOString(), source: "login", ...overrides
    };
  }
  const login = (id: string) => loginMcpServer({
    server: "café", provider: provider(), env, paste: true, readPaste: async () => value("code"),
    fetch: async () => response(id), now: () => fixedTime
  });
  function reauth(operation: () => unknown): boolean {
    try { operation(); return false; } catch (error) { return classifyMcpReauth(error); }
  }
  function mutateFixture(change: (raw: { generation?: number; servers: Array<Record<string, unknown>> }) => void): void {
    const file = mcpTokenStorePath(env);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    change(raw);
    writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
  }

  it("C1", () => {
    const p = provider();
    const canonical = createMcpTokenBinding("HTTP://LOCALHOST:80/a/../mcp", p.authorizeUrl, p.tokenUrl, p.clientId);
    expect(canonical?.resource === "http://localhost/mcp", "C1: scheme host port and path normalize").toBe(true);
    setMcpToken(record("c1"), env);
    expect(getMcpBearerToken("café", env, binding()) === value("c1"), "C1: complete binding authorizes disclosure").toBe(true);
    expect(getMcpBearerToken("café", env) === undefined, "C1: legacy API cannot disclose").toBe(true);
  });

  it("C2", () => {
    setMcpToken(record("c2"), env);
    for (const field of ["resource", "issuer", "tokenUrl", "clientId"] as const) {
      const partial: { -readonly [K in keyof McpTokenBinding]?: McpTokenBinding[K] } = { ...binding() };
      delete partial[field];
      expect(getMcpBearerToken("café", env, partial as McpTokenBinding) === undefined,
        "C2: incomplete current binding refuses").toBe(true);
    }
    for (const field of ["resource", "issuer", "tokenUrl", "clientId"] as const) {
      setMcpToken(record("c2"), env);
      mutateFixture((raw) => { delete (raw.servers[0]!.binding as Record<string, unknown>)[field]; });
      expect(getMcpBearerToken("café", env, binding()) === undefined, "C2: incomplete stored binding refuses").toBe(true);
    }
  });

  it("C3", () => {
    setMcpToken(record("c3"), env);
    for (const alias of ["CAFÉ", " café ", "café".normalize("NFD")]) {
      expect(getMcpToken(alias, env) === undefined && getMcpBearerToken(alias, env, binding()) === undefined,
        "C3: raw and bearer APIs use exact names").toBe(true);
    }
    setMcpToken(record("c3-other", { server: "CAFÉ" }), env);
    expect(loadMcpTokens(env).size === 2 && getMcpBearerToken("café", env, binding()) === value("c3"),
      "C3: distinct exact names retain distinct records").toBe(true);
  });

  it("C4", () => {
    setMcpToken(record("c4"), env);
    const current = binding();
    for (const changed of [
      { ...current, issuer: current.issuer.replace("/a/", "/b/") },
      { ...current, tokenUrl: current.tokenUrl.replace("/a/", "/b/") },
      { ...current, resource: `${current.resource}?tenant=b` },
      { ...current, resource: current.resource.replace("/mcp/", "/MCP/") },
      { ...current, clientId: "fixture-other-client" }
    ]) {
      expect(getMcpBearerToken("café", env, changed) === undefined, "C4: tenant path query and client changes refuse").toBe(true);
    }
  });

  it("C5", () => {
    const p = provider();
    const entry = { name: "café", url: p.resource, oauth: p };
    expect(resolveMcpServerBinding(entry) !== undefined, "C5: actual configured resource binds").toBe(true);
    expect(resolveMcpServerBinding({ ...entry, url: `${p.resource}/other` }) === undefined,
      "C5: resource override cannot authorize a different transport").toBe(true);
    expect(resolveMcpServerBinding({ name: "café", url: p.resource }) === undefined,
      "C5: missing issuer metadata refuses").toBe(true);
  });

  it("C6", async () => {
    await login("c6");
    const p = provider();
    const raw = { chat: { mcpServers: [{ name: "café", url: p.resource, oauth: p }] } };
    writeFileSync(path.join(home, "config.json"), JSON.stringify(raw), { mode: 0o600 });
    const projected = pickChatConfig(raw).mcpServers?.[0];
    if (projected === undefined) throw new Error("SETUP: projected server unavailable");
    expect(resolveMcpHttpAuthToken(projected, env, () => undefined) === value("c6"),
      "C6: real config projection retains bound login usability").toBe(true);
    raw.chat.mcpServers[0]!.oauth.clientId = "fixture-other-client";
    writeFileSync(path.join(home, "config.json"), JSON.stringify(raw), { mode: 0o600 });
    expect(reauth(() => resolveMcpHttpAuthToken(projected, env, () => undefined)),
      "C6: changed current user metadata refuses").toBe(true);
  });

  it("C7", () => {
    setMcpToken(record("c7"), env);
    const p = provider();
    const server = { name: "café", url: `${p.resource}/other`, oauth: p, authTokenEnv: "FIXTURE_ACCESS" };
    expect(reauth(() => resolveMcpHttpAuthToken(server, { ...env, FIXTURE_ACCESS: value("alternate") }, () => value("other"))),
      "C7: mismatched OAuth does not downgrade to an unrelated bearer").toBe(true);
  });

  it("C8", async () => {
    const before = await login("c8-same");
    const started = deferred<void>();
    const release = deferred<Response>();
    const pending = refreshMcpServerToken({ server: "café", env, now: () => fixedTime,
      fetch: async () => { started.resolve(); return release.promise; }
    }).then(() => false, (error: unknown) => error instanceof McpRefreshSupersededError && error.message.length === 0);
    await started.promise;
    logoutMcpServer("café", env);
    const after = await login("c8-same");
    release.resolve(response("c8-stale"));
    expect(await pending, "C8: revoked generation returns a typed silent discard").toBe(true);
    expect((after.record.generation ?? 0) > (before.record.generation ?? 0), "C8: logout never resets generation").toBe(true);
    expect(getMcpBearerToken("café", env, binding()) === value("c8-same"), "C8: same bytes and timestamp do not permit ABA").toBe(true);
    expect(!loadMcpOAuthReceipts(env).some((entry) => entry.event === "refresh"), "C8: discarded refresh creates no receipt").toBe(true);
  });

  it("C9", async () => {
    await login("c9");
    const started = deferred<void>();
    const release = deferred<Response>();
    const pending = refreshMcpServerToken({ server: "café", env,
      fetch: async () => { started.resolve(); return release.promise; }
    }).then(() => false, (error: unknown) => error instanceof McpRefreshSupersededError);
    await started.promise;
    await refreshMcpServerToken({ server: "café", env, fetch: async () => response("c9-winner") });
    release.resolve(response("c9-late"));
    expect(await pending, "C9: overlapping refresh cannot overwrite the winner").toBe(true);
    expect(getMcpBearerToken("café", env, binding()) === value("c9-winner"), "C9: winning rotation remains current").toBe(true);
    expect(loadMcpOAuthReceipts(env).filter((entry) => entry.event === "refresh").length === 1,
      "C9: only committed rotation receives a receipt").toBe(true);
  });

  it("C10", async () => {
    const mutable = provider();
    const started = deferred<void>();
    const release = deferred<Response>();
    const pending = loginMcpServer({ server: "café", provider: mutable, env, paste: true,
      readPaste: async () => value("code"), fetch: async () => { started.resolve(); return release.promise; }
    });
    await started.promise;
    mutable.resource += "/changed";
    mutable.authorizeUrl += "/changed";
    mutable.clientId += "-changed";
    release.resolve(response("c10"));
    await pending;
    expect(getMcpBearerToken("café", env, binding()) === value("c10"), "C10: provider snapshot binds the actual exchange").toBe(true);
  });

  it("C11", () => {
    setMcpToken(record("c11"), env);
    const lock = `${mcpTokenStorePath(env)}.lock`;
    mkdirSync(lock, { mode: 0o700 });
    let refused = false;
    try { setMcpToken(record("c11-new"), env); } catch (error) { refused = error instanceof PrivateFileWriteError; }
    expect(refused && getMcpBearerToken("café", env, binding()) === value("c11"),
      "C11: another writer or crashed lock never permits overwrite").toBe(true);
    rmSync(lock, { recursive: true });
    const saved = setMcpToken(record("c11-new"), env);
    expect((saved.generation ?? 0) > 1, "C11: successful later transaction advances generation").toBe(true);
  });

  it("C12", () => {
    for (const field of ["generation", "binding"] as const) {
      setMcpToken(record("c12"), env);
      mutateFixture((raw) => { delete raw.servers[0]![field]; });
      expect(getMcpBearerToken("café", env, binding()) === undefined, "C12: legacy persisted identity cannot disclose").toBe(true);
    }
    for (const changed of [{ tokenUrl: "http://127.0.0.1:43104/token" }, { clientId: "fixture-other-client" }]) {
      setMcpToken(record("c12", changed), env);
      expect(getMcpBearerToken("café", env, binding()) === undefined, "C12: inconsistent record metadata refuses").toBe(true);
    }
  });

  it("C13", () => {
    for (const resource of ["file:///tmp/mcp", "http://fixture@127.0.0.1/mcp", "http://127.0.0.1/mcp#fragment", " not-a-url "]) {
      expect(canonicalMcpResource(resource) === undefined, "C13: ambiguous or non-HTTP resources refuse").toBe(true);
    }
  });

  it("C14", () => {
    setMcpToken(record("c14"), env);
    mutateFixture((raw) => { raw.generation = Number.MAX_SAFE_INTEGER; });
    let refused = false;
    try { setMcpToken(record("c14-new"), env); } catch (error) { refused = error instanceof PrivateFileWriteError; }
    expect(refused && getMcpBearerToken("café", env, binding()) === value("c14"),
      "C14: generation overflow cannot wrap or replace a record").toBe(true);
  });
});
