import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  pluginSecretsPath,
  readPluginSecretValuesSync,
  removePluginSecrets,
  setPluginSecrets,
} from "../plugin-secrets.js";
import {
  loadChatMcpTools,
  McpCredentialStoreError,
  resolveMcpHttpAuthToken,
} from "./mcp-bridge.js";
import { logoutMcpServer, refreshMcpServerToken } from "./mcp-oauth.js";
import { describeMcpProbeAuth } from "./mcp-probe.js";
import { applyDoctorMcpRemoteState } from "../doctor/mcp-sign-in.js";
import {
  deleteMcpSecret,
  getMcpSecret,
  mcpSecretNames,
  mcpSecretsPath,
  setMcpSecret,
} from "./mcp-secrets.js";
import {
  appendMcpOAuthReceipt,
  assertMcpTokensCanBeSaved,
  createMcpTokenBinding,
  getMcpToken,
  loadMcpOAuthReceipts,
  mcpOAuthReceiptsPath,
  mcpStoreNotes,
  mcpTokenStorePath,
  removeMcpToken,
  setMcpToken,
} from "./mcp-token-store.js";
import {
  PrivateFileUnsafePathError,
  PrivateFileWriteError,
  readPrivateFile,
  writePrivateFileAtomic,
} from "./private-file-write.js";

// The Windows code on any system: real files, with stand-in answers for the rights that only Windows knows.
// private-file-windows.win32.test.ts runs the same code against real rights.
const encryption = vi.hoisted(() => ({ works: false, seals: 0, opens: 0 }));
vi.mock("./windows-encryption.js", async (original) => {
  const head = Buffer.from("01000000d08c9ddf0115d1118c7a00c04fc297eb", "hex");
  const turned = (bytes: Uint8Array) => Buffer.from(bytes.map((byte) => byte ^ 0x5a));
  return {
    ...(await original<typeof import("./windows-encryption.js")>()),
    sealOnWindows: (bytes: Uint8Array) => {
      encryption.seals += 1;
      return encryption.works ? Buffer.concat([head, turned(bytes)]) : undefined;
    },
    openSealedOnWindows: (sealed: Uint8Array) => {
      encryption.opens += 1;
      return encryption.works ? turned(sealed.subarray(head.length)) : undefined;
    },
  };
});
const rights = vi.hoisted(() => ({
  shared: new Set<string>(),
  stubborn: false,
  ours: true,
  ownerChecks: 0,
  checks: 0,
  order: [] as string[],
  renameErrors: [] as string[],
}));
vi.mock("./windows-access-rights.js", async (original) => {
  const { realpathSync } = await import("node:fs");
  const has = (target: string): boolean =>
    [...rights.shared].some((entry) => realpathSync(entry) === target);
  return {
    ...(await original<typeof import("./windows-access-rights.js")>()),
    isPrivateOnWindows: (target: string) => {
      rights.checks += 1;
      rights.order.push("check");
      return !has(target);
    },
    makePrivateOnWindows: (target: string) => {
      if (!rights.stubborn)
        for (const entry of [...rights.shared])
          if (realpathSync(entry) === target) rights.shared.delete(entry);
    },
    belongsToPersonOnWindows: () => {
      rights.ownerChecks += 1;
      return rights.ours;
    },
  };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (typeof args[0] === "number") rights.order.push("bytes");
      actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    renameSync: (from: string, to: string) => {
      const code = rights.renameErrors.shift();
      if (code !== undefined) throw Object.assign(new Error(code), { code, syscall: "rename" });
      actual.renameSync(from, to);
    },
  };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

describe.skipIf(process.platform === "win32")("private files on Windows", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let home: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "omega-private-windows-")));
    home = path.join(root, "Jo Müller", ".omega");
    env = { OMEGA_HOME: home };
    vi.stubEnv("HOME", path.join(root, "Jo Müller"));
    Object.assign(rights, {
      stubborn: false,
      ours: true,
      ownerChecks: 0,
      checks: 0,
      order: [],
      renameErrors: [],
    });
    Object.assign(encryption, { works: false, seals: 0, opens: 0 });
    rights.shared.clear();
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const token = (server: string, value = `fixture-${server}`) => ({
    server,
    accessToken: new RedactedSecret(value, "fixture"),
    tokenUrl: "http://127.0.0.1/token",
    clientId: "fixture",
    updatedAt: new Date(0).toISOString(),
    source: "login" as const,
  });
  const message = (operation: () => unknown): string => {
    try {
      operation();
    } catch (error) {
      expect(error).toBeInstanceOf(PrivateFileWriteError);
      expect((error as Error).message).not.toContain(root);
      return (error as Error).message;
    }
    throw new Error("nothing was refused");
  };

  it("saves, reads, replaces and removes tokens, receipts and secrets", () => {
    setMcpToken(token("a"), env);
    setMcpToken(token("b"), env);
    setMcpToken(token("a", "fixture-new"), env);
    expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-new");
    expect(getMcpToken("b", env)?.accessToken.reveal()).toBe("fixture-b");
    expect(removeMcpToken("a", env)).toBe(true);
    expect(getMcpToken("a", env)).toBeUndefined();
    appendMcpOAuthReceipt({ event: "grant", server: "a", env });
    expect(loadMcpOAuthReceipts(env)).toHaveLength(1);
    setMcpSecret("FIXTURE", "one", env);
    expect(getMcpSecret("FIXTURE", env)).toBe("one");
    expect(deleteMcpSecret("FIXTURE", env)).toBe(true);
    expect(fs.readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("asks Windows nothing when there is no saved file, and not again for a file it just checked", () => {
    expect(getMcpToken("a", env)).toBeUndefined();
    expect(rights.checks).toBe(0);
    setMcpToken(token("a"), env);
    rights.checks = 0;
    for (let i = 0; i < 10; i += 1) getMcpToken("a", env);
    expect(rights.checks).toBe(0);
  });

  it("checks the rights of the new file before the first byte is in it", () => {
    writePrivateFileAtomic(path.join(home, "case.json"), "secret");
    expect(rights.order).toEqual(["check", "check", "bytes"]);
  });

  it("makes its own folder private again, but not somebody else's", () => {
    fs.mkdirSync(home, { recursive: true });
    rights.shared.add(home);
    setMcpToken(token("a"), env);
    expect(rights.shared.size).toBe(0);

    const other = path.join(root, "team");
    fs.mkdirSync(other);
    rights.shared.add(other);
    const otherEnv = { OMEGA_HOME: other };
    expect(message(() => setMcpToken(token("a"), otherEnv))).toMatch(
      /^Windows could not encrypt the credentials, and other people may be able to open Omega's home folder.*Set OMEGA_HOME/u,
    );
    expect(message(() => assertMcpTokensCanBeSaved(otherEnv))).toMatch(/Set OMEGA_HOME/u);
    expect(fs.readdirSync(other)).toEqual([]);
    expect(rights.shared.has(other)).toBe(true);
    expect(rights.ownerChecks).toBe(0); // it is refused before its owner matters
  });

  it("refuses when the rights cannot be made or proven private, or the folder belongs to somebody else", () => {
    fs.mkdirSync(home, { recursive: true });
    rights.shared.add(home);
    rights.stubborn = true;
    expect(message(() => setMcpSecret("FIXTURE", "one", env))).toMatch(/other people/u);
    expect(fs.readdirSync(home)).toEqual([]);

    const other = path.join(root, "other");
    fs.mkdirSync(other);
    rights.ours = false;
    expect(message(() => setMcpSecret("FIXTURE", "one", { OMEGA_HOME: other }))).toMatch(
      /^Windows could not encrypt the credentials, and Omega's home folder belongs to another account.*Set OMEGA_HOME/u,
    );
  });

  it("does not use a file others can open, and says what to do", () => {
    setMcpToken(token("a"), env);
    const file = mcpTokenStorePath(env);
    const before = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, before); // a change, so the rights are asked again
    rights.shared.add(file);
    expect(message(() => getMcpToken("a", env))).toMatch(/Delete the mcp-\*\.json files/u);
    expect(message(() => setMcpToken(token("b"), env))).toMatch(/sign in again/u);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("follows no link for the folder or the file", () => {
    const target = path.join(root, "target");
    fs.mkdirSync(target);
    fs.mkdirSync(path.dirname(home));
    fs.symlinkSync(target, home);
    expect(message(() => setMcpSecret("FIXTURE", "one", env))).toMatch(/is a link/u);
    expect(fs.readdirSync(target)).toEqual([]);

    fs.unlinkSync(home);
    fs.mkdirSync(home);
    const elsewhere = path.join(target, "elsewhere.json");
    fs.writeFileSync(elsewhere, "{}");
    fs.symlinkSync(elsewhere, mcpSecretsPath(env));
    expect(message(() => getMcpSecret("FIXTURE", env))).toMatch(/is a link/u);
    expect(message(() => setMcpSecret("FIXTURE", "one", env))).toMatch(/is a link/u);
    expect(fs.readFileSync(elsewhere, "utf8")).toBe("{}");
  });

  it("waits for a program that holds the file for a moment and keeps the old file when it does not let go", () => {
    const file = path.join(home, "case.json");
    writePrivateFileAtomic(file, "old");
    rights.renameErrors = ["EPERM", "EBUSY", "EACCES"];
    writePrivateFileAtomic(file, "new");
    expect(readPrivateFile(file)).toBe("new");
    rights.renameErrors = ["ENOSPC"];
    expect(message(() => writePrivateFileAtomic(file, "newer"))).toMatch(/disk is not full/u);
    expect(readPrivateFile(file)).toBe("new");
    expect(fs.readdirSync(home)).toEqual(["case.json"]);
  });

  it("keeps a file it cannot read when it should save, and says why", () => {
    const contents = ["", "\0\0\0", "{ cut of", "null", "[]", '{"future":1}'];
    fs.mkdirSync(home, { recursive: true });
    const refused = (file: string, content: string | Buffer, operations: (() => unknown)[]) => {
      fs.writeFileSync(file, content);
      for (const operation of operations)
        expect(message(operation)).toMatch(
          /^Omega cannot read the file .*damaged, or another version .*delete the mcp-\*\.json files .*sign in again\.$/u,
        );
      expect(fs.readFileSync(file)).toEqual(Buffer.from(content));
      fs.unlinkSync(file);
    };
    const entry = { ...token("a"), accessToken: "fixture" };
    for (const content of [
      ...contents,
      JSON.stringify({ servers: [entry, { ...entry, clientId: 1 }] }),
    ])
      refused(mcpTokenStorePath(env), content, [
        () => assertMcpTokensCanBeSaved(env),
        () => setMcpToken(token("b"), env),
        () => removeMcpToken("a", env),
        () => logoutMcpServer("a", env),
      ]);
    for (const content of [...contents, '{"entries":[{}]}'])
      refused(mcpOAuthReceiptsPath(env), content, [
        () => assertMcpTokensCanBeSaved(env),
        () => appendMcpOAuthReceipt({ event: "grant", server: "a", env }),
      ]);
    for (const content of [...contents.slice(0, -1), '{"FIXTURE":{"future":1}}'])
      refused(mcpSecretsPath(env), content, [
        () => setMcpSecret("OTHER", "one", env),
        () => deleteMcpSecret("FIXTURE", env),
      ]);
    expect(fs.readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps plugin secrets it does not know", () => {
    removePluginSecrets("one", env);
    expect(fs.existsSync(home)).toBe(false);
    fs.mkdirSync(home, { recursive: true });
    const file = pluginSecretsPath(env);
    for (const content of [
      "{ cut of",
      "[]",
      '{"version":2}',
      '{"one@root":{"KEY":{"future":1}}}',
    ]) {
      fs.writeFileSync(file, content);
      expect(readPluginSecretValuesSync(env)).toEqual({});
      for (const operation of [
        () => setPluginSecrets("two@root", { KEY: "fixture" }, env),
        () => removePluginSecrets("one", env),
      ])
        expect(operation).toThrow(/enter the plugins' secrets again\.$/u);
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
    fs.unlinkSync(file);
    setPluginSecrets("one@root", { KEY: "fixture" }, env);
    setPluginSecrets("two@root", { KEY: "fixture" }, env);
    removePluginSecrets("one", env);
    expect(readPluginSecretValuesSync(env)).toEqual({ "two@root": { KEY: "fixture" } });
  });

  it("goes on without a damaged file when it only reads", async () => {
    fs.mkdirSync(home, { recursive: true });
    for (const file of [mcpTokenStorePath(env), mcpSecretsPath(env), mcpOAuthReceiptsPath(env)])
      fs.writeFileSync(file, "{ cut of");
    expect(getMcpToken("a", env)).toBeUndefined();
    expect(loadMcpOAuthReceipts(env)).toEqual([]);
    expect(getMcpSecret("FIXTURE", env)).toBeUndefined();
    expect(mcpSecretNames(env)).toEqual([]);
    // A server that needs no login still connects, with the token of the environment if one is set.
    const server = { name: "plain", url: "http://127.0.0.1:9/mcp" };
    expect(resolveMcpHttpAuthToken(server, env, () => undefined)).toBeUndefined();
    // A server that fails ends neither the others nor the start of the chat.
    const loaded = await loadChatMcpTools([{ name: "broken", command: "fixture" }], {
      env,
      mcpClientFactory: () => {
        throw new Error("does not start");
      },
    });
    expect(loaded.notes.join()).toContain("broken");
    expect(mcpStoreNotes(env)).toEqual([expect.stringMatching(/^Omega cannot read the file/u)]);
  });

  it("explains a failed server also when others can open the saved secrets", () => {
    setMcpSecret("FIXTURE", "one", env);
    fs.appendFileSync(mcpSecretsPath(env), " ");
    rights.shared.add(mcpSecretsPath(env));
    expect(mcpSecretNames(env)).toEqual([]);
    expect(mcpStoreNotes(env)).toEqual([expect.stringMatching(/^other people may be able/u)]);
    expect(mcpStoreNotes(env, false)).toEqual([]);
  });

  it("says that the saved keys cannot be read, not that a key is missing", async () => {
    setMcpSecret("FIXTURE", "one", env);
    fs.appendFileSync(mcpSecretsPath(env), " ");
    rights.shared.add(mcpSecretsPath(env));
    const server = { name: "docs", url: "https://mcp.example/mcp", authTokenEnv: "FIXTURE" };
    expect(describeMcpProbeAuth(server, env)).toMatch(
      /^bearer FIXTURE \(saved keys cannot be read: other people may be able/u,
    );
    const row = {
      id: "mcp-config",
      group: "mcp",
      label: "MCP config",
      expected: "x",
      status: "ok",
      measured: "1 server(s) configured",
    } as const;
    const [checked] = applyDoctorMcpRemoteState([row], [server], env);
    expect(checked).toMatchObject({
      status: "warn",
      measured: expect.stringContaining("saved keys cannot be read: other people may be able"),
    });
    const loaded = await loadChatMcpTools([server], { env }, { hintSurface: "line" });
    expect(loaded.tools).toEqual([]);
    expect(loaded.notes.join("\n")).toContain("other people may be able");
  });

  it("removes no login and spends no refresh token when the receipt cannot be written", async () => {
    const url = "http://127.0.0.1/token";
    const binding = createMcpTokenBinding("http://127.0.0.1/mcp", url, url, "fixture")!;
    setMcpToken({ ...token("a"), binding, refreshToken: new RedactedSecret("r", "fixture") }, env);
    fs.writeFileSync(mcpOAuthReceiptsPath(env), "{ cut of");
    expect(message(() => logoutMcpServer("a", env))).toMatch(/^Omega cannot read the file/u);
    const asked = vi.fn();
    await expect(refreshMcpServerToken({ server: "a", env, fetch: asked })).rejects.toThrow(
      /^Omega cannot read the file/u,
    );
    expect(asked).not.toHaveBeenCalled();
    expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-a");
  });

  it("keeps the content check of the caller", () => {
    const file = path.join(home, "case.json");
    expect(() =>
      writePrivateFileAtomic(file, "secret", {
        screen: () => {
          throw new Error("no");
        },
      }),
    ).toThrow(/screening/u);
    expect(fs.existsSync(home)).toBe(false);
  });

  it("encrypts what it saves, reads it back and asks Windows once for the same content", () => {
    encryption.works = true;
    setMcpToken(token("a"), env);
    setMcpSecret("FIXTURE", "one", env);
    appendMcpOAuthReceipt({ event: "grant", server: "a", env });
    for (const file of [mcpTokenStorePath(env), mcpSecretsPath(env), mcpOAuthReceiptsPath(env)])
      expect(fs.readFileSync(file).toString("latin1")).not.toMatch(/fixture|FIXTURE|server/u);
    expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-a");
    expect(getMcpSecret("FIXTURE", env)).toBe("one");
    expect(encryption.opens).toBe(0); // this process saved it
    const other = path.join(root, "copy");
    fs.cpSync(home, other, { recursive: true });
    for (let i = 0; i < 5; i += 1)
      expect(getMcpSecret("FIXTURE", { OMEGA_HOME: other })).toBe("one");
    expect(encryption.opens).toBe(1);
  });

  it("reads the text file of an Omega that did not encrypt, and encrypts it with the next save", () => {
    setMcpToken(token("a"), env);
    expect(fs.readFileSync(mcpTokenStorePath(env), "utf8")).toContain("fixture-a");
    encryption.works = true;
    expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-a");
    setMcpToken(token("b"), env);
    expect(fs.readFileSync(mcpTokenStorePath(env), "latin1")).not.toContain("fixture");
    expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-a");
    expect(getMcpToken("b", env)?.accessToken.reveal()).toBe("fixture-b");
  });

  it("keeps an encrypted file that Windows does not open, for reading, saving and removing", () => {
    encryption.works = true;
    setMcpToken(token("a"), env);
    setMcpSecret("FIXTURE", "one", env);
    const files = [mcpTokenStorePath(env), mcpSecretsPath(env)];
    // The same files on another computer: this process has not seen what is in them.
    const other = path.join(root, "copy");
    fs.cpSync(home, other, { recursive: true });
    const otherEnv = { OMEGA_HOME: other };
    encryption.works = false;
    for (const operation of [
      () => assertMcpTokensCanBeSaved(otherEnv),
      () => getMcpToken("a", otherEnv),
      () => setMcpToken(token("b"), otherEnv),
      () => removeMcpToken("a", otherEnv),
      () => getMcpSecret("FIXTURE", otherEnv),
      () => setMcpSecret("OTHER", "two", otherEnv),
      () => deleteMcpSecret("FIXTURE", otherEnv),
    ])
      expect(message(operation)).toMatch(
        /^Windows did not decrypt .*not changed.*, delete the mcp-/u,
      );
    for (const file of files)
      expect(fs.readFileSync(path.join(other, path.basename(file)))).toEqual(fs.readFileSync(file));
    // A server without a login and a key still connects. Whatever could be sent instead of a login is not.
    const server = { name: "plain", url: "http://127.0.0.1:9/mcp" };
    const authorize = (more: object) => () =>
      resolveMcpHttpAuthToken(
        { ...server, ...more },
        { ...otherEnv, KEY: "fixture-key" },
        () => undefined,
      );
    expect(authorize({})()).toBeUndefined();
    expect(authorize({ authTokenEnv: "KEY" })).toThrow(McpCredentialStoreError);
    expect(authorize({ authTokenEnv: "KEY" })).toThrow(/unreadable: Windows did not decrypt/u);
    const oauth = { authorizeUrl: server.url, tokenUrl: server.url, clientId: "fixture" };
    expect(authorize({ oauth })).toThrow(McpCredentialStoreError);
    encryption.works = true;
    expect(getMcpToken("a", otherEnv)?.accessToken.reveal()).toBe("fixture-a");
  });

  it("saves encrypted in a folder others can open, but uses no text from there", () => {
    const other = path.join(root, "team");
    fs.mkdirSync(other);
    rights.shared.add(other);
    const otherEnv = { OMEGA_HOME: other };
    encryption.works = true;
    assertMcpTokensCanBeSaved(otherEnv);
    setMcpToken(token("a"), otherEnv);
    expect(getMcpToken("a", otherEnv)?.accessToken.reveal()).toBe("fixture-a");
    expect(rights.shared.has(other)).toBe(true);
    expect(rights.ownerChecks).toBe(0);
    fs.writeFileSync(mcpTokenStorePath(otherEnv), '{"servers":[]}');
    expect(message(() => getMcpToken("a", otherEnv))).toMatch(/^other people may be able/u);
    expect(message(() => setMcpToken(token("b"), otherEnv))).toMatch(/^other people may be able/u);
    expect(fs.readFileSync(mcpTokenStorePath(otherEnv), "utf8")).toBe('{"servers":[]}');
  });

  it("follows no link for encrypted files either", () => {
    encryption.works = true;
    const target = path.join(root, "target");
    fs.mkdirSync(target);
    fs.mkdirSync(path.dirname(home));
    fs.symlinkSync(target, home);
    expect(message(() => setMcpSecret("FIXTURE", "one", env))).toMatch(/is a link/u);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("reports an untrusted folder or file as an unsafe path", () => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(mcpTokenStorePath(env), "{}");
    rights.shared.add(mcpTokenStorePath(env));
    expect(() => getMcpToken("a", env)).toThrow(PrivateFileUnsafePathError);
  });
});
