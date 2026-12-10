import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownField } from "../own-fields.js";
import { createProfilesSlashCommand, runProfilesCommand } from "./profile-surface.js";
import {
  createProfile, getProfile, loadProfileRegistry, profileConnection, profileConnectStore,
  profileMemoryNamespace, profilesRegistryPath, PROFILES_PROTOCOL, ProfileAccessDeniedError,
  setActiveProfile, setProfileConnection, type ProfileConnection,
} from "./profiles.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

let home: string;
let env: NodeJS.ProcessEnv;
const alpha = { studioServer: "https://studio.example.test/api", controlPlane: "http://127.0.0.1:8787" };
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-profile-connection-"));
  env = { OMEGA_HOME: home };
  createProfile({ env, name: "alpha", budget: { tokenBudget: 500, costBudgetUsd: 2 } });
  createProfile({ env, name: "beta" });
});
afterEach(() => { vi.clearAllMocks(); rmSync(home, { recursive: true, force: true }); });
const scoped = (name: string): NodeJS.ProcessEnv => ({ ...env, OMEGA_PROFILE: name });
const run = (line: string, targetEnv = env): Promise<string> => runProfilesCommand({ io: { env: targetEnv }, json: false }, line);
const bytes = (): string => readFileSync(profilesRegistryPath(env), "utf8");
function receipt(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid receipt");
  return ownField(parsed, "profiles");
}

describe("profile connection registry", () => {
  it("sets, resolves, replaces and clears atomically without changing tenant scopes or budgets", () => {
    const before = getProfile(env, "alpha"), directory = profileConnectStore(env, "alpha").dir;
    const memory = profileMemoryNamespace(env, "alpha");
    expect(setProfileConnection(env, "Alpha", alpha)).toEqual({ ...before, connection: alpha });
    expect(profileConnection(env, "alpha")).toEqual(alpha);
    expect(profileConnection(env)).toBeUndefined();
    expect((statSync(profilesRegistryPath(env)).mode & 0o777)).toBe(0o600);
    expect(readdirSync(home).filter((name) => name.includes(".tmp-"))).toEqual([]);
    setProfileConnection(env, "alpha", { studioServer: "http://[::1]:9000" });
    expect(profileConnection(env, "alpha")).toEqual({ studioServer: "http://[::1]:9000" });
    setProfileConnection(env, "alpha", undefined);
    expect(getProfile(env, "alpha")).toEqual(before);
    expect(profileConnection(env, "alpha")).toBeUndefined();
    expect(profileConnectStore(env, "alpha").dir).toBe(directory);
    expect(profileMemoryNamespace(env, "alpha")).toBe(memory);
    expect(loadProfileRegistry(env).protocol).toBe(PROFILES_PROTOCOL);
  });

  it("switches the connection with the active pointer and honors the environment override", () => {
    setProfileConnection(env, "alpha", alpha);
    setProfileConnection(env, "beta", { studioServer: "http://localhost:9100" });
    setActiveProfile(env, "alpha");
    expect(profileConnection(env)).toEqual(alpha);
    setActiveProfile(env, "beta");
    expect(profileConnection(env)).toEqual({ studioServer: "http://localhost:9100" });
    expect(profileConnection(scoped("alpha"))).toEqual(alpha);
  });

  it("never falls back to another tenant and denies cross-tenant reads, writes and clears", () => {
    setProfileConnection(env, "alpha", alpha);
    const before = bytes();
    expect(profileConnection(scoped("beta"))).toBeUndefined();
    expect(() => profileConnection(scoped("beta"), "alpha")).toThrow(ProfileAccessDeniedError);
    expect(() => setProfileConnection(scoped("beta"), "alpha", alpha)).toThrow(ProfileAccessDeniedError);
    expect(() => setProfileConnection(scoped("beta"), "alpha", undefined)).toThrow(ProfileAccessDeniedError);
    expect(() => profileConnection(scoped("missing"), "alpha")).toThrow(ProfileAccessDeniedError);
    expect(() => setProfileConnection(scoped("missing"), "alpha", alpha)).toThrow(ProfileAccessDeniedError);
    expect(bytes()).toBe(before);
    expect(setProfileConnection(scoped("alpha"), "alpha", alpha).connection).toEqual(alpha);
  });

  it("loads a legacy registry unchanged without a protocol bump", () => {
    const legacy = { protocol: PROFILES_PROTOCOL, activeName: "alpha", profiles: [
      { name: "alpha", role: "tenant", createdAt: "2026-01-01T00:00:00.000Z", budget: { tokenBudget: 10 } },
    ] };
    writeFileSync(profilesRegistryPath(env), JSON.stringify(legacy));
    const before = bytes();
    expect(loadProfileRegistry(env)).toEqual(legacy);
    expect(profileConnection(env)).toBeUndefined();
    expect(bytes()).toBe(before);
  });

  it("ignores malformed stored connection metadata without discarding the tenant or budget", () => {
    const original = getProfile(env, "alpha");
    writeFileSync(profilesRegistryPath(env), JSON.stringify({ protocol: PROFILES_PROTOCOL, activeName: "alpha", profiles: [
      { ...original, connection: { studioServer: "http://remote.example.test", token: "not-a-path" } },
    ] }));
    expect(getProfile(env, "alpha")).toEqual(original);
    expect(profileConnection(env)).toBeUndefined();
  });

  it.each([
    "http://remote.example.test", "http://127.evil.example.test", "ftp://localhost/file", "javascript:alert(1)", "/relative",
    "https://user:password@example.test", "https://@example.test", "https://example.test?token=x",
    "https://example.test#fragment", "https://example.test?", "https://example.test#",
    "https://example.test/\npath", "https://example.test/\\path", " http://localhost:9000", "",
  ])("rejects unsafe URL %j before writing either URL field", (url) => {
    const before = bytes();
    for (const field of ["studioServer", "controlPlane"] as const) {
      expect(() => setProfileConnection(env, "alpha", { [field]: url })).toThrow();
      expect(bytes()).toBe(before);
    }
  });

  it.each(["relative/token", "~/token", "", "/tmp/token\u001b", "/tmp/token\u2028"])("rejects token path %j before writing", (tokenFile) => {
    const before = bytes();
    expect(() => setProfileConnection(env, "alpha", { tokenFile })).toThrow();
    expect(bytes()).toBe(before);
  });

  it.each<[unknown]>([[null], [[]], ["value"], [{ studioServer: 3 }], [{ tokenFile: 3 }], [{ token: "raw-value" }]])("rejects malformed connection %j before writing", (connection) => {
    const before = bytes();
    expect(() => setProfileConnection(env, "alpha", connection as unknown as ProfileConnection)).toThrow();
    expect(bytes()).toBe(before);
  });

  it("rejects unknown or implicit-default mutation targets without writing", () => {
    const before = bytes();
    for (const name of ["missing", "../alpha", "default"]) {
      expect(() => setProfileConnection(env, name, alpha)).toThrow();
      expect(bytes()).toBe(before);
    }
    expect(() => profileConnection(env, "missing")).toThrow();
    expect(() => profileConnection(env, "../alpha")).toThrow();
  });
});

describe("/profiles connection", () => {
  it("round-trips set/show/clear on the active tenant with one-line JSON receipts", async () => {
    setActiveProfile(env, "alpha");
    expect(await run(`/profiles connection set --studio-server ${alpha.studioServer} --control-plane ${alpha.controlPlane}`)).toContain("Connection for");
    const shown = await run("/profiles connection show --json");
    expect(receipt(shown)).toMatchObject({ action: "connection-show", name: "alpha", connection: alpha });
    expect(shown.trim().includes("\n")).toBe(false);
    expect(await run("/profiles connection show")).toContain(alpha.studioServer);
    expect(await run("/profiles connection clear")).toContain("cleared");
    expect(receipt(await run("/profiles connection show --json"))).toMatchObject({ connection: null });
    expect(await run("/profiles connection show")).toContain("not configured");
  });

  it("keeps another tenant's connection out of the surface, including explicit target attempts", async () => {
    setProfileConnection(env, "alpha", alpha);
    const before = bytes();
    for (const command of ["show", "show alpha", "set alpha --studio-server https://other.example.test", "clear alpha"]) {
      const out = await run(`/profiles connection ${command} --json`, scoped("beta"));
      expect(out).not.toContain(alpha.studioServer);
      expect(out).not.toContain(alpha.controlPlane);
      if (command !== "show") expect(receipt(out)).toMatchObject({ error: expect.any(String) });
    }
    expect(bytes()).toBe(before);
    expect(await run("/profiles --json", scoped("beta"))).not.toContain(alpha.studioServer);
    expect(await run("/profiles connection show --json", scoped("alpha"))).toContain(alpha.studioServer);
  });

  it("allows the operator to name a tenant and follows subsequent active switches", async () => {
    expect(receipt(await run(`/profiles connection set alpha --studio-server ${alpha.studioServer} --json`))).toMatchObject({ action: "connection-set", name: "alpha" });
    await run("/profiles use alpha");
    expect(await run("/profiles connection show")).toContain(alpha.studioServer);
    await run("/profiles use beta");
    expect(await run("/profiles connection show")).not.toContain(alpha.studioServer);
  });

  it.each([
    "", "wat", "set", "set --studio-server", "set --studio-server --json", "set --token-file relative",
    "set --studio-server https://example.test --studio-server https://other.test",
    "set --token raw-value", "set --label work", "set --json --json", "set alpha beta --studio-server https://example.test",
    "show --studio-server https://example.test", "clear --token-file /tmp/token", 'set --token-file "unterminated',
  ])("renders a usage error for %j without writing", async (args) => {
    const before = bytes();
    const output = await runProfilesCommand({ io: { env: scoped("alpha") }, json: true }, `/profiles connection ${args}`);
    expect(receipt(output)).toMatchObject({ error: expect.any(String) });
    expect(bytes()).toBe(before);
  });

  it("does not echo credentials from invalid URL or raw-token flags in errors", async () => {
    const secret = randomBytes(32).toString("base64url"), before = bytes();
    for (const flag of [`--studio-server https://user:${secret}@example.test`, `--token ${secret}`]) {
      const output = await run(`/profiles connection set ${flag} --json`, scoped("alpha"));
      expect(receipt(output)).toMatchObject({ error: expect.any(String) });
      expect(output).not.toContain(secret);
    }
    expect(bytes()).toBe(before);
  });

  it("stores only a token path, supports spaces, and never reads or prints the token file contents", async () => {
    const tokenFile = path.join(home, "token with spaces"), secret = randomBytes(32).toString("base64url");
    writeFileSync(tokenFile, secret, { mode: 0o600 });
    vi.mocked(readFileSync).mockClear();
    const outputs = [await run(`/profiles connection set alpha --token-file "${tokenFile}" --json`),
      await run("/profiles connection show alpha --json"), await run("/profiles connection show alpha"),
      await run("/profiles connection clear alpha --json")];
    expect(outputs[0]).toContain(tokenFile);
    expect(outputs.join("")).not.toContain(secret);
    expect(bytes()).not.toContain(secret);
    expect(vi.mocked(readFileSync).mock.calls.some(([file]) => String(file) === tokenFile)).toBe(false);
    // A path is configuration, not a read requirement; it may be provisioned later.
    const absent = path.join(home, "not-created-yet");
    setProfileConnection(env, "alpha", { tokenFile: absent });
    expect(profileConnection(env, "alpha")).toEqual({ tokenFile: absent });
  });

  it("does not open a directory supplied as a token path", async () => {
    // Reading it as UTF-8 would fail on the platforms used by the CLI.
    expect(receipt(await run(`/profiles connection set alpha --token-file "${home}" --json`))).toMatchObject({ connection: { tokenFile: home } });
    expect(vi.mocked(readFileSync).mock.calls.some(([file]) => String(file) === home)).toBe(false);
  });

  it("exposes connection help and routes through the existing slash command", async () => {
    const output: string[] = [];
    const command = createProfilesSlashCommand({ io: { env: scoped("alpha"), stdout: { write(value: string) { output.push(value); return true; } } }, json: true });
    expect(command.summary).toContain("connection");
    expect(await run("/profiles")).toContain("/profiles connection");
    await command.run("/profiles connection show", undefined as never);
    expect(receipt(output.join(""))).toMatchObject({ action: "connection-show", name: "alpha", connection: null });
  });
});
