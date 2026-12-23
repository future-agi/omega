import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectCredential } from "../connect/store.js";
import { synchronizeReusedCredential } from "../connect/reuse-sync.js";
import { resolveMcpHttpAuthToken } from "./mcp-bridge.js";
import { loginMcpServer, logoutMcpServer, refreshMcpServerToken } from "./mcp-oauth.js";
import { getMcpSecret, mcpSecretsPath, setMcpSecret } from "./mcp-secrets.js";
import {
  appendMcpOAuthReceipt, getMcpToken, loadMcpOAuthReceipts, mcpOAuthReceiptsPath,
  mcpTokenStorePath, setMcpToken, type McpTokenRecord
} from "./mcp-token-store.js";

// This portable suite imports only APIs present on Route B. All values and paths
// are synthetic, transport is injected, and no missing export counts as RED.
const probe = vi.hoisted(() => ({ readFailure: false, renameFailure: false, events: [] as string[] }));
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (probe.readFailure) throw Object.assign(new Error("fixture I/O refusal"), { code: "EIO" });
      return actual.readFileSync(...args);
    },
    fsyncSync: (fd: number) => {
      probe.events.push(actual.fstatSync(fd).isDirectory() ? "flush-directory" : "flush-file");
      return actual.fsyncSync(fd);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      probe.events.push("rename");
      if (probe.renameFailure) throw Object.assign(new Error("fixture rename refusal"), { code: "EIO" });
      return actual.renameSync(...args);
    }
  };
});

const synthetic = (name: string) => `c26-fixture-${name}-not-a-real-credential`;
const provider = () => ({
  authorizeUrl: "http://127.0.0.1:43103/tenant/a/authorize",
  tokenUrl: "http://127.0.0.1:43103/tenant/a/token", clientId: "c26-fixture-client",
  scopes: [] as string[], resource: "http://127.0.0.1:43101/mcp/a"
});
const response = (name: string) => new Response(JSON.stringify({
  access_token: synthetic(name), refresh_token: synthetic(`${name}-refresh`), expires_in: 3600
}), { status: 200, headers: { "content-type": "application/json" } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(tmpdir(), "c26-mcpcred-"));
  env = { HOME: home, USERPROFILE: home, OMEGA_HOME: home };
  probe.readFailure = false; probe.renameFailure = false; probe.events = [];
});
afterEach(() => {
  probe.readFailure = false; probe.renameFailure = false;
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});
function token(server = "Exact", value = "original"): McpTokenRecord {
  return { server, accessToken: new RedactedSecret(synthetic(value), "fixture"),
    tokenUrl: provider().tokenUrl, clientId: provider().clientId,
    updatedAt: "2026-01-01T00:00:00Z", source: "login" };
}
const login = (name = "original") => loginMcpServer({
  server: "Exact", provider: provider(), env, paste: true,
  readPaste: async () => "synthetic-code", fetch: async () => response(name)
});
function reused(name: string): ConnectCredential {
  return { vendor: "openai", authMode: "oauth", source: "reuse",
    secret: new RedactedSecret(synthetic(name), "fixture") };
}
async function syncFixture() {
  const store = new OmegaConnectStore({ dir: path.join(home, "connect") });
  await store.acknowledgeTos("2026-01-01T00:00:00Z");
  await store.setCredential(reused("stored"));
  return { store, config: await store.load(), foreign: reused("foreign") };
}

describe("C26 MCPCRED portable behavioral regressions", () => {
  it.each(["resource", "authorizeUrl", "tokenUrl", "clientId"] as const)(
    "NEW-cli-004 refuses changed %s without disclosing the stored bearer", async (field) => {
      await login();
      const p = provider();
      const entry = { name: "Exact", url: p.resource, oauth: { ...p } };
      expect(resolveMcpHttpAuthToken(entry, env, () => undefined) === synthetic("original")).toBe(true);
      if (field === "resource") { entry.url += "/different"; entry.oauth.resource = entry.url; }
      else entry.oauth[field] += "-different";
      expect(() => resolveMcpHttpAuthToken(entry, env, () => undefined), "changed current identity must require login").toThrow();
    }
  );

  it("NEW-cli-005 case-distinct names retain separate credentials", () => {
    setMcpToken(token("Exact", "upper"), env); setMcpToken(token("exact", "lower"), env);
    expect(getMcpToken("Exact", env)?.accessToken.reveal() === synthetic("upper"), "case alias must not overwrite").toBe(true);
    expect(getMcpToken("exact", env)?.accessToken.reveal() === synthetic("lower")).toBe(true);
    expect(getMcpToken(" Exact ", env)).toBeUndefined();
  });

  it("NEW-cli-005 duplicate exact persisted names are quarantined", () => {
    setMcpToken(token(), env);
    const file = mcpTokenStorePath(env); const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.servers.push({ ...raw.servers[0], accessToken: synthetic("duplicate") });
    fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
    expect(getMcpToken("Exact", env), "ambiguous duplicate identity must not choose a credential").toBeUndefined();
  });

  it("NEW-cli-006 late refresh cannot undo logout or emit a refresh receipt", async () => {
    await login();
    const started = deferred<void>(); const release = deferred<Response>();
    const pending = refreshMcpServerToken({ server: "Exact", env,
      fetch: async () => { started.resolve(); return release.promise; }
    }).then(() => "committed", () => "refused");
    await started.promise;
    logoutMcpServer("Exact", env);
    release.resolve(response("late"));
    expect(await pending, "revoked generation must not commit").toBe("refused");
    expect(getMcpToken("Exact", env)).toBeUndefined();
    expect(loadMcpOAuthReceipts(env).some((r) => r.event === "refresh")).toBe(false);
  });

  it("NEW-cli-003 unreadable current store yields no stale credential", async () => {
    const { store, config, foreign } = await syncFixture();
    vi.spyOn(store, "load").mockRejectedValueOnce(new Error("fixture unreadable store"));
    const result = await synchronizeReusedCredential({ vendor: "openai", store, config,
      readForeignCredential: async () => ({ ok: true, credential: foreign, origin: "fixture" }) });
    expect(result === undefined, "current store failure must not return the preliminary credential").toBe(true);
  });

  it("NEW-cli-003 failed persistence yields no uncommitted credential", async () => {
    const { store, config, foreign } = await syncFixture();
    vi.spyOn(store, "setCredential").mockRejectedValueOnce(new Error("fixture persistence failure"));
    const result = await synchronizeReusedCredential({ vendor: "openai", store, config,
      readForeignCredential: async () => ({ ok: true, credential: foreign, origin: "fixture" }) });
    expect(result === undefined, "unknown commit state must not serve foreign bytes").toBe(true);
  });

  it.each(["login", "logout"] as const)("cli-a-16 sync preserves a newer %s", async (operation) => {
    const { store, config, foreign } = await syncFixture();
    const peer = new OmegaConnectStore({ dir: path.join(home, "connect") });
    const originalLoad = store.load.bind(store);
    vi.spyOn(store, "load").mockImplementationOnce(async () => {
      const observed = await originalLoad();
      if (operation === "logout") await peer.clearCredential("openai");
      else await peer.setCredential({ ...reused("new-login"), source: "login" });
      return observed;
    });
    const result = await synchronizeReusedCredential({ vendor: "openai", store, config,
      readForeignCredential: async () => ({ ok: true, credential: foreign, origin: "fixture" }) });
    const saved = (await peer.load()).credentials.openai;
    expect(saved?.secret.reveal() !== foreign.secret.reveal(), "sync must not overwrite the winning writer").toBe(true);
    expect(result?.secret.reveal() !== foreign.secret.reveal(), "sync must not return the losing generation").toBe(true);
    if (operation === "logout") expect(saved === undefined && result === undefined).toBe(true);
    else expect(saved?.source === "login" && result?.source === "login").toBe(true);
  });

  it("cli-a-04 configured OAuth never falls back to an environment bearer", () => {
    const p = provider(); const entry = { name: "Exact", url: p.resource, oauth: p, authTokenEnv: "FIXTURE_ACCESS" };
    expect(() => resolveMcpHttpAuthToken(entry, { ...env, FIXTURE_ACCESS: synthetic("fallback") }, () => undefined),
      "configured OAuth without a usable login must require reauthentication").toThrow();
  });

  it("cli-a-09 secret reads refuse a symlink without consuming its target", () => {
    const target = path.join(home, "synthetic-target.json");
    fs.writeFileSync(target, JSON.stringify({ FIXTURE_ACCESS: synthetic("target") }), { mode: 0o600 });
    fs.symlinkSync(target, mcpSecretsPath(env));
    expect(() => getMcpSecret("FIXTURE_ACCESS", env), "credential paths must not follow symlinks").toThrow();
  });

  it("cli-a-10 token update refuses loose permissions and preserves prior bytes", () => {
    setMcpToken(token(), env); const file = mcpTokenStorePath(env); const before = fs.readFileSync(file);
    fs.chmodSync(file, 0o644);
    expect(() => setMcpToken(token("Other"), env), "loose-mode input is not a trusted merge source").toThrow();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("cli-a-11 Windows writes refuse before creating credential files when the rights cannot be checked", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
      expect(() => setMcpSecret("FIXTURE_ACCESS", synthetic("win32"), env), "nothing can be proven private without the Windows programs").toThrow();
      expect(fs.existsSync(mcpSecretsPath(env))).toBe(false);
    } finally { Object.defineProperty(process, "platform", descriptor); }
  });

  it("cli-a-m01 receipt reads and appends refuse loose permissions", () => {
    appendMcpOAuthReceipt({ event: "grant", server: "Exact", env });
    const file = mcpOAuthReceiptsPath(env); const before = fs.readFileSync(file); fs.chmodSync(file, 0o644);
    expect(() => loadMcpOAuthReceipts(env), "unsafe receipt input must not be consumed").toThrow();
    expect(() => appendMcpOAuthReceipt({ event: "revoke", server: "Exact", env })).toThrow();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("cli-a-m02 failed token read cannot discard another server", () => {
    setMcpToken(token(), env); const file = mcpTokenStorePath(env); const before = fs.readFileSync(file);
    probe.readFailure = true;
    try { expect(() => setMcpToken(token("Other"), env), "I/O refusal must not become an empty map").toThrow(); }
    finally { probe.readFailure = false; }
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it.each(["token", "receipt"] as const)("cli-a-m06 %s writes flush stage then parent and clean failed stages", (kind) => {
    const write = () => kind === "token" ? setMcpToken(token(), env)
      : appendMcpOAuthReceipt({ event: "grant", server: "Exact", env });
    write();
    expect(probe.events, "durable publication must flush file before rename and parent after").toEqual(["flush-file", "rename", "flush-directory"]);
    const before = fs.readdirSync(home).sort();
    probe.renameFailure = true;
    expect(write).toThrow(); probe.renameFailure = false;
    expect(fs.readdirSync(home).sort(), "failed staging must not leave credential bytes behind").toEqual(before);
  });

  it("NEW-cli-007 token writers refuse an existing cross-process lock", () => {
    setMcpToken(token(), env); const file = mcpTokenStorePath(env); const before = fs.readFileSync(file);
    fs.mkdirSync(`${file}.lock`, { mode: 0o700 });
    expect(() => setMcpToken(token("Other"), env), "lock contention must not admit a concurrent writer").toThrow();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("NEW-cli-008 loose-mode secrets are neither read nor merged", () => {
    setMcpSecret("FIXTURE_ACCESS", synthetic("original"), env);
    const file = mcpSecretsPath(env); const before = fs.readFileSync(file); fs.chmodSync(file, 0o644);
    expect(() => getMcpSecret("FIXTURE_ACCESS", env), "loose-mode secret must not be consumed").toThrow();
    expect(() => setMcpSecret("OTHER", synthetic("new"), env)).toThrow();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("NEW-cli-009 unreadable secrets cannot become an empty update", () => {
    setMcpSecret("FIXTURE_ACCESS", synthetic("original"), env);
    const file = mcpSecretsPath(env); const before = fs.readFileSync(file); probe.readFailure = true;
    try { expect(() => setMcpSecret("OTHER", synthetic("new"), env), "read failure must preserve other secrets").toThrow(); }
    finally { probe.readFailure = false; }
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("NEW-cli-010 secret replacement uses flushed atomic publication", () => {
    setMcpSecret("FIXTURE_ACCESS", synthetic("original"), env);
    expect(probe.events, "secret destination must be replaced only after flushing its stage").toEqual(["flush-file", "rename", "flush-directory"]);
    const file = mcpSecretsPath(env); const before = fs.readFileSync(file); const names = fs.readdirSync(home).sort();
    probe.renameFailure = true;
    expect(() => setMcpSecret("OTHER", synthetic("new"), env)).toThrow(); probe.renameFailure = false;
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.readdirSync(home).sort()).toEqual(names);
  });
});
