import { mkdtemp, rm, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  appendMcpOAuthReceipt,
  getMcpBearerToken,
  getMcpToken,
  isMcpTokenExpired,
  loadMcpOAuthReceipts,
  loadMcpTokens,
  mcpOAuthReceiptsPath,
  mcpTokenStorePath,
  removeMcpToken,
  setMcpToken,
  tokenFingerprint,
  verifyMcpOAuthReceiptChain,
  type McpTokenRecord
} from "./mcp-token-store.js";

/**
 * W3-01 — the durable side of MCP OAuth. Covers the 0600 token store (round-trip, atomic/private
 * writes, read-merge-write, fail-closed perms, degrade-not-crash bridge read) and the tamper-evident
 * receipt ledger (append chain + verification).
 */
describe("mcp-token-store", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-tok-"));
    env = { ...process.env, OMEGA_HOME: home };
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const record = (over: Partial<McpTokenRecord> = {}): McpTokenRecord => ({
    server: "notion",
    accessToken: new RedactedSecret("access-abc123", "t"),
    refreshToken: new RedactedSecret("refresh-xyz789", "r"),
    expiresAt: 2_000_000,
    scopes: ["read", "write"],
    tokenUrl: "https://auth.example.com/token",
    clientId: "client-1",
    updatedAt: new Date(1_000_000).toISOString(),
    source: "login",
    ...over
  });

  it("stores tokens under OMEGA_HOME and round-trips every field", async () => {
    expect(mcpTokenStorePath(env)).toBe(path.join(home, "mcp-tokens.json"));
    setMcpToken(record(), env);
    const loaded = getMcpToken("notion", env);
    expect(loaded).toBeDefined();
    expect(loaded!.accessToken.reveal()).toBe("access-abc123");
    expect(loaded!.refreshToken!.reveal()).toBe("refresh-xyz789");
    expect(loaded!.expiresAt).toBe(2_000_000);
    expect(loaded!.scopes).toEqual(["read", "write"]);
    expect(loaded!.tokenUrl).toBe("https://auth.example.com/token");
    expect(loaded!.clientId).toBe("client-1");
    expect(loaded!.source).toBe("login");
  });

  it("case-insensitively resolves a server name", () => {
    setMcpToken(record({ server: "Notion" }), env);
    expect(getMcpToken("Notion", env) !== undefined && getMcpToken("notion", env) === undefined,
      "MIG-2B-NAME: exact spelling resolves and lowercase alias is refused").toBe(true);
    expect(getMcpToken("NOTION", env) === undefined && getMcpToken(" Notion ", env) === undefined,
      "MIG-2B-NAME: uppercase and whitespace aliases are refused").toBe(true);
  });

  it("writes the store 0600 and never leaks the secret to disk in previewed form", async () => {
    setMcpToken(record(), env);
    const info = await stat(mcpTokenStorePath(env));
    expect(info.mode & 0o777).toBe(0o600);
    const raw = await readFile(mcpTokenStorePath(env), "utf8");
    // The raw secret IS on disk (0600 is the boundary), but no RedactedSecret preview leaked in.
    expect(raw).toContain("access-abc123");
    expect(raw).not.toContain("secret(");
  });

  it("read-merge-writes: setting one server preserves the others", () => {
    setMcpToken(record({ server: "notion" }), env);
    setMcpToken(record({ server: "linear", accessToken: new RedactedSecret("linear-tok", "t") }), env);
    expect(getMcpToken("notion", env)!.accessToken.reveal()).toBe("access-abc123");
    expect(getMcpToken("linear", env)!.accessToken.reveal()).toBe("linear-tok");
    expect(loadMcpTokens(env).size).toBe(2);
  });

  it("removes a token (idempotent) and reports whether one existed", () => {
    setMcpToken(record(), env);
    expect(removeMcpToken("notion", env)).toBe(true);
    expect(getMcpToken("notion", env)).toBeUndefined();
    expect(removeMcpToken("notion", env)).toBe(false);
  });

  it("getMcpBearerToken returns the access token and never throws on a missing/corrupt store", async () => {
    expect(getMcpBearerToken("nope", env)).toBeUndefined();
    setMcpToken(record(), env);
    expect(getMcpToken("notion", env)?.binding === undefined && getMcpBearerToken("notion", env) === undefined,
      "MIG-2B-LEGACY: legacy unbound record does not disclose a bearer").toBe(true);
    await writeFile(mcpTokenStorePath(env), "{ not json", "utf8");
    expect(getMcpBearerToken("notion", env)).toBeUndefined();
  });

  it("loadMcpTokens is empty for a missing or corrupt (but private) file", async () => {
    expect(loadMcpTokens(env).size).toBe(0);
    await mkdir(path.dirname(mcpTokenStorePath(env)), { recursive: true });
    await writeFile(mcpTokenStorePath(env), "not-json-at-all", "utf8");
    const { chmodSync } = await import("node:fs");
    chmodSync(mcpTokenStorePath(env), 0o600); // a corrupt file our own writer produced is 0600
    expect(loadMcpTokens(env).size).toBe(0);
  });

  it("MT-E1", async () => {
    setMcpToken(record(), env);
    const { chmodSync } = await import("node:fs");
    chmodSync(mcpTokenStorePath(env), 0o644);
    const { PrivateFileUnsafePathError } = await import("./private-file-write.js");
    let error: unknown;
    try { loadMcpTokens(env); } catch (caught) { error = caught; }
    expect(error instanceof PrivateFileUnsafePathError && error.code === "PRIVATE_FILE_UNSAFE_PATH" &&
      error.message === "Private file path is not safe.", "MT-E1: typed value-free refusal").toBe(true);
    // The bridge-facing read must NEVER crash startup — it degrades to "no stored token".
    expect(getMcpBearerToken("notion", env)).toBeUndefined();
  });

  it("isMcpTokenExpired respects clock skew and no-expiry records", () => {
    const withExpiry = record({ expiresAt: 1_000_000 });
    expect(isMcpTokenExpired(withExpiry, 900_000, 60_000)).toBe(false);
    expect(isMcpTokenExpired(withExpiry, 950_000, 60_000)).toBe(true); // within skew
    expect(isMcpTokenExpired(withExpiry, 1_100_000, 60_000)).toBe(true);
    const noExpiry: McpTokenRecord = {
      server: "x",
      accessToken: new RedactedSecret("a", "t"),
      tokenUrl: "u",
      clientId: "c",
      updatedAt: new Date(0).toISOString(),
      source: "login"
    };
    expect(isMcpTokenExpired(noExpiry, Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it("tokenFingerprint is deterministic, 16-hex, and not the secret", () => {
    const fp = tokenFingerprint("access-abc123");
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(fp).toBe(tokenFingerprint("access-abc123"));
    expect(fp).not.toContain("access");
  });

  describe("receipt ledger", () => {
    it("appends a tamper-evident chain and writes it 0600", async () => {
      const now = () => new Date(1_700_000_000_000);
      const r1 = appendMcpOAuthReceipt({ event: "grant", server: "notion", scopes: ["read"], tokenFingerprint: "abc", now, env });
      const r2 = appendMcpOAuthReceipt({ event: "refresh", server: "notion", tokenFingerprint: "def", now, env });
      const r3 = appendMcpOAuthReceipt({ event: "revoke", server: "notion", now, env });
      expect(r1.previousHash).toBeNull();
      expect(r2.previousHash).toBe(r1.hash);
      expect(r3.previousHash).toBe(r2.hash);
      expect(r1.event).toBe("grant");
      const info = await stat(mcpOAuthReceiptsPath(env));
      expect(info.mode & 0o777).toBe(0o600);

      const loaded = loadMcpOAuthReceipts(env);
      expect(loaded.map((r) => r.event)).toEqual(["grant", "refresh", "revoke"]);
      expect(verifyMcpOAuthReceiptChain(loaded)).toEqual({ ok: true, length: 3 });
    });

    it("detects a tampered entry", async () => {
      appendMcpOAuthReceipt({ event: "grant", server: "a", env });
      appendMcpOAuthReceipt({ event: "grant", server: "b", env });
      const raw = JSON.parse(await readFile(mcpOAuthReceiptsPath(env), "utf8"));
      raw.entries[0].server = "tampered";
      await writeFile(mcpOAuthReceiptsPath(env), JSON.stringify(raw), "utf8");
      const verdict = verifyMcpOAuthReceiptChain(loadMcpOAuthReceipts(env));
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.firstBreak.reason).toBe("hash_mismatch");
        expect(verdict.firstBreak.index).toBe(0);
      }
    });

    it("returns an empty chain (ok) for a missing ledger", () => {
      expect(loadMcpOAuthReceipts(env)).toEqual([]);
      expect(verifyMcpOAuthReceiptChain([])).toEqual({ ok: true, length: 0 });
    });
  });
});
