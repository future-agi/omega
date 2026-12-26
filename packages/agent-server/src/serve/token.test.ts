import { lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { fsyncSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isServeTokenDigest, mintServeToken, resolveServeToken, SERVE_TOKEN_ENV, serveTokenDigest } from "./token.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync) };
});

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-token-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("resolveServeToken", () => {
  it("refuses to start without a token, and names both ways to give one", () => {
    expect(() => resolveServeToken({ env: {} })).toThrow(/needs a bearer token.*--token-file.*OMEGA_SERVE_TOKEN/s);
  });

  it("reads OMEGA_SERVE_TOKEN and removes it from the environment it read it from", () => {
    const token = mintServeToken();
    const env: NodeJS.ProcessEnv = { [SERVE_TOKEN_ENV]: ` ${token}\n` };
    expect(resolveServeToken({ env })).toEqual({ token, digest: serveTokenDigest(token), source: "env" });
    expect(env[SERVE_TOKEN_ENV]).toBeUndefined();
  });

  it("refuses a variable or file that does not hold a 256-bit base64url token", async () => {
    expect(() => resolveServeToken({ env: { [SERVE_TOKEN_ENV]: "hunter2" } })).toThrow("is not a token");
    const file = path.join(dir, "short");
    await writeFile(file, "short\n");
    expect(() => resolveServeToken({ tokenFile: file, env: {} })).toThrow("does not hold a token");
    // Windows PowerShell's `>` saves UTF-16: the message says so, and which command writes a file that works.
    await writeFile(file, `\uFEFF${mintServeToken()}\r\n`, "utf16le");
    expect(() => resolveServeToken({ tokenFile: file, env: {} })).toThrow(/is saved as UTF-16.*Delete it and start omega serve with --token-file <path> --create-token-file/);
  });

  it("prefers the token file, and still strips the variable", () => {
    const env: NodeJS.ProcessEnv = { [SERVE_TOKEN_ENV]: mintServeToken() };
    const missing = path.join(dir, "missing");
    expect(() => resolveServeToken({ tokenFile: missing, env })).toThrow("does not exist");
    expect(env[SERVE_TOKEN_ENV]).toBeUndefined();
  });

  it("creates a 0600 token file when asked, then reads the same token back", async () => {
    const file = path.join(dir, "nested", "serve.token");
    const created = resolveServeToken({ tokenFile: file, createTokenFile: true, env: {} });
    expect(created.source).toBe("created");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await readFile(file, "utf8")).trim()).toBe(created.token);
    expect(resolveServeToken({ tokenFile: file, createTokenFile: true, env: {} })).toEqual({ token: created.token, digest: created.digest, source: "file", file });
    expect(() => resolveServeToken({ createTokenFile: true, env: {} })).toThrow("needs --token-file");
  });

  it("leaves no file behind when the disk is full, so the next start makes the token", async () => {
    const file = path.join(dir, "serve.token");
    const options = { tokenFile: file, createTokenFile: true, env: {} };
    vi.mocked(fsyncSync).mockImplementationOnce(() => { throw Object.assign(new Error("ENOSPC: no space left on device, fsync"), { code: "ENOSPC" }); });
    expect(() => resolveServeToken(options)).toThrow("no space left on device");
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(resolveServeToken(options)).toMatchObject({ source: "created", file });
  });

  it("never writes a new token through a dangling symlink at the token path (fi-security P3)", async () => {
    const target = path.join(dir, "elsewhere", "planted.token");
    const file = path.join(dir, "serve.token");
    await symlink(target, file);
    expect(() => resolveServeToken({ tokenFile: file, createTokenFile: true, env: {} })).toThrow("symbolic link to nothing");
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
  });

  it("reuses a file that appears at the path (never overwrites it), and reads a symlink to a real token file", async () => {
    const real = path.join(dir, "secret", "token");
    const created = resolveServeToken({ tokenFile: real, createTokenFile: true, env: {} });
    const mounted = path.join(dir, "mounted.token");
    await symlink(real, mounted); // a Kubernetes secret mount is a symlink into ..data
    expect(resolveServeToken({ tokenFile: mounted, createTokenFile: true, env: {} })).toMatchObject({ token: created.token, source: "file" });
    expect((await readFile(real, "utf8")).trim()).toBe(created.token);
  });

  it("takes the token's sha256 digest instead of the token, from the variable or a file, and then holds no token", async () => {
    const token = mintServeToken();
    const digest = serveTokenDigest(token);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(isServeTokenDigest(digest)).toBe(true);
    expect(isServeTokenDigest(token)).toBe(false);
    const env: NodeJS.ProcessEnv = { [SERVE_TOKEN_ENV]: `${digest.toUpperCase().replace("SHA256:", "sha256:")}\n` };
    expect(resolveServeToken({ env })).toEqual({ digest, source: "env" });
    expect(env[SERVE_TOKEN_ENV]).toBeUndefined();
    const file = path.join(dir, "digest");
    await writeFile(file, `${digest}\n`);
    expect(resolveServeToken({ tokenFile: file, env: {} })).toEqual({ digest, source: "file", file });
    expect(() => resolveServeToken({ env: { [SERVE_TOKEN_ENV]: "sha256:abc" } })).toThrow("is not a token");
  });
});
