import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import path from "node:path";
import { setMcpSecret, getMcpSecret, mcpSecretNames, deleteMcpSecret, mcpSecretsPath } from "./mcp-secrets.js";

describe("mcp-secrets (governed 0600 store)", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-mcp-secrets-"));
    env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("round-trips a secret by env-var name under OMEGA_HOME", () => {
    expect(getMcpSecret("NOTION_TOKEN", env)).toBeUndefined(); // none yet
    setMcpSecret("NOTION_TOKEN", "secret_abc", env);
    expect(getMcpSecret("NOTION_TOKEN", env)).toBe("secret_abc");
    expect(mcpSecretsPath(env)).toBe(path.join(home, "mcp-secrets.json"));
  });

  it("writes the file with 0600 perms (owner-only) — the security crux", () => {
    setMcpSecret("TOK", "v", env);
    if (platform() !== "win32") {
      const mode = statSync(mcpSecretsPath(env)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it("MS-R1", async () => {
    const { PrivateFileUnsafePathError } = await import("./private-file-write.js");
    const { chmodSync } = await import("node:fs");
    const { randomUUID } = await import("node:crypto");
    const needle = ["fixture", randomUUID(), randomUUID()].join("-");
    const file = mcpSecretsPath(env);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, "{}", { mode: 0o644 });
    chmodSync(file, 0o644);
    const original = statSync(file);
    let error: unknown;
    try { setMcpSecret("TOK", needle, env); } catch (caught) { error = caught; }
    expect(error instanceof PrivateFileUnsafePathError && error.code === "PRIVATE_FILE_UNSAFE_PATH",
      "MS-R1: typed unsafe-input refusal").toBe(true);
    const final = statSync(file);
    expect(final.mode === original.mode && (final.mode & 0o777) === 0o644, "MS-R1: unsafe mode unchanged").toBe(true);
    expect(final.dev === original.dev && final.ino === original.ino, "MS-R1: original inode retained").toBe(true);
    const bytes = readFileSync(file, "utf8");
    expect(bytes === "{}" && !bytes.includes(needle), "MS-R1: bytes unchanged without fixture").toBe(true);
  });

  it("lists NAMES only (never values)", () => {
    setMcpSecret("A_TOKEN", "secret_a", env);
    setMcpSecret("B_KEY", "secret_b", env);
    const names = mcpSecretNames(env);
    expect(names).toEqual(["A_TOKEN", "B_KEY"]);
    expect(JSON.stringify(names)).not.toContain("secret_a");
  });

  it("MS-C1", () => {
    const file = mcpSecretsPath(env);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, "{ broken", { encoding: "utf8", mode: 0o600 });
    expect((statSync(path.dirname(file)).mode & 0o777) === 0o700, "MS-C1: private parent fixture").toBe(true);
    expect((statSync(file).mode & 0o777) === 0o600, "MS-C1: private corrupt fixture").toBe(true);
    expect(mcpSecretNames(env).length === 0, "MS-C1: corrupt store has no names").toBe(true);
    expect(getMcpSecret("X", env) === undefined, "MS-C1: corrupt store has no value").toBe(true);
  });

  it("delete removes a secret", () => {
    setMcpSecret("TOK", "v", env);
    expect(deleteMcpSecret("TOK", env)).toBe(true);
    expect(getMcpSecret("TOK", env)).toBeUndefined();
    expect(deleteMcpSecret("TOK", env)).toBe(false);
  });

  it("an empty stored value reads as undefined (treated as unset)", () => {
    setMcpSecret("TOK", "", env);
    expect(getMcpSecret("TOK", env)).toBeUndefined();
  });

  it("does not leak the value into the on-disk JSON keys (value only under its name)", () => {
    setMcpSecret("TOK", "supersecret", env);
    const raw = readFileSync(mcpSecretsPath(env), "utf8");
    // the value is present (it's the store) but ONLY as TOK's value, and the file is 0600-guarded
    expect(JSON.parse(raw)).toEqual({ TOK: "supersecret" });
  });
});
