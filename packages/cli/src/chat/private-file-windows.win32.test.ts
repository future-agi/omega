import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { getMcpSecret, mcpSecretNames, mcpSecretsPath, setMcpSecret } from "./mcp-secrets.js";
import { getMcpToken, mcpTokenStorePath, removeMcpToken, setMcpToken } from "./mcp-token-store.js";
import { readPrivateFile } from "./private-file-write.js";
import { isSealed, sealOnWindows } from "./windows-encryption.js";

// Real rights, links and processes: only on Windows. The CI job that runs it builds the CLI first, for the processes.
const system32 = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const dist = fileURLToPath(new URL("../../dist/chat/", import.meta.url));

// Windows does not encrypt everywhere: not in a remote login with a key, for example. Both ways are right.
const encrypts =
  process.platform === "win32" && sealOnWindows(Buffer.from("fixture")) !== undefined;

/**
 * Owner and rights as .NET reads them, a second opinion next to icacls. Not with Get-Acl: below PowerShell 7 (the shell
 * of the CI job) Windows PowerShell finds PowerShell 7's module for it first and cannot load that one.
 */
function sddl(target: string): string {
  const kind = fs.statSync(target).isDirectory() ? "Directory" : "File";
  const result = spawnSync(
    path.win32.join(system32, "WindowsPowerShell\\v1.0\\powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = 'Stop'; [System.IO.${kind}]::GetAccessControl($env:OMEGA_TEST_TARGET).GetSecurityDescriptorSddlForm('All')`,
    ],
    { encoding: "utf8", env: { ...process.env, OMEGA_TEST_TARGET: target } },
  );
  const text = result.stdout.trim();
  if (result.status !== 0 || text === "")
    throw new Error(`the rights could not be read (exit ${result.status}): ${result.stderr}`);
  return text;
}

function icacls(...args: string[]): void {
  const result = spawnSync(path.win32.join(system32, "icacls.exe"), args, { encoding: "latin1" });
  if (result.status !== 0) throw new Error(result.stdout + result.stderr);
}

/** A second Omega: the built stores in their own process. */
function other(code: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    const secrets = await import(${JSON.stringify(pathToFileURL(path.join(dist, "mcp-secrets.js")).href)});
    const files = await import(${JSON.stringify(pathToFileURL(path.join(dist, "private-file-write.js")).href)});
    const fs = await import("node:fs");
    ${code}`,
    ],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] },
  );
}
const ended = (child: ChildProcess) =>
  new Promise<number | null>((resolve) => {
    child.once("exit", resolve);
  });
const said = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    child.stdout!.once("data", () => {
      resolve();
    });
  });

describe.runIf(process.platform === "win32")(
  "private files with real Windows rights",
  { timeout: 60_000 },
  () => {
    let root: string;
    let env: NodeJS.ProcessEnv;
    let home: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(tmpdir(), "omega Müller 张 "));
      home = path.join(root, "home");
      env = { OMEGA_HOME: home };
    });
    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    });
    it("leaves a folder that Omega did not make with its owner", () => {
      const me = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
      for (const [owner, short, ours] of [
        ["S-1-5-18", "O:SY", true], // SYSTEM
        ["S-1-5-32-544", "O:BA", true], // Administrators
        ["S-1-5-32-546", "O:BG", false], // Guests
      ] as const) {
        const folder = path.join(root, owner);
        fs.mkdirSync(folder);
        icacls(folder, "/inheritance:r", "/grant:r", `${me}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F");
        try {
          icacls(folder, "/setowner", `*${owner}`);
        } catch {
          return; // only an administrator gives a folder away
        }
        const save = () => setMcpSecret("FIXTURE", "one", { OMEGA_HOME: folder });
        if (ours || encrypts) save();
        else expect(save).toThrow(/home folder belongs to another account/u);
        expect(sddl(folder), owner).toMatch(new RegExp(`^${short}`, "u"));
      }
    });
    const token = (server: string) => ({
      server,
      accessToken: new RedactedSecret(`fixture-${server}`, "fixture"),
      tokenUrl: "http://127.0.0.1/token",
      clientId: "fixture",
      updatedAt: new Date(0).toISOString(),
      source: "login" as const,
    });

    it("saves a token that only this person, SYSTEM and Administrators can open, and removes it", () => {
      icacls(root, "/grant", "*S-1-5-32-545:(OI)(CI)R"); // all users may read what is made here
      setMcpToken(token("a"), env);
      expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-a");
      for (const target of [home, mcpTokenStorePath(env)]) {
        const text = sddl(target);
        expect(text).toMatch(/D:P/u); // nothing comes from the folder above any more
        const accounts = [...text.matchAll(/\(A;[^;]*;[^;]*;;;([^)]+)\)/gu)].map(
          (match) => match[1]!,
        );
        expect(accounts).toHaveLength(3);
        expect(accounts.filter((account) => !["SY", "BA"].includes(account))).toEqual([
          expect.stringMatching(/^(LA|S-1-5-21-.*)$/u),
        ]);
      }
      expect(removeMcpToken("a", env)).toBe(true);
      expect(getMcpToken("a", env)).toBeUndefined();
    });

    it("encrypts for this person when Windows does it here", () => {
      setMcpSecret("FIXTURE", "one", env);
      expect(isSealed(fs.readFileSync(mcpSecretsPath(env)))).toBe(encrypts);
      expect(fs.readFileSync(mcpSecretsPath(env), "latin1").includes("FIXTURE")).toBe(!encrypts);
      expect(getMcpSecret("FIXTURE", env)).toBe("one");
    });

    it("does not use or replace a file that any account of the computer could have made", () => {
      const made = spawnSync(
        path.win32.join(system32, "WindowsPowerShell\\v1.0\\powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Add-Type -AssemblyName System.Security; $b = [Text.Encoding]::UTF8.GetBytes('{\"FIXTURE\":\"planted\"}'); [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b, $null, 'LocalMachine'))",
        ],
        { encoding: "utf8" },
      );
      const planted = Buffer.from(made.stdout.trim(), "base64");
      expect(isSealed(planted)).toBe(true);
      setMcpSecret("FIXTURE", "one", env);
      fs.writeFileSync(mcpSecretsPath(env), planted);
      expect(() => getMcpSecret("FIXTURE", env)).toThrow(/Windows did not decrypt/u);
      expect(() => setMcpSecret("OTHER", "two", env)).toThrow(/Windows did not decrypt/u);
      expect(fs.readFileSync(mcpSecretsPath(env))).toEqual(planted);
    });

    it("saves in a folder others can read only what is encrypted", () => {
      fs.mkdirSync(home);
      icacls(home, "/grant", "*S-1-5-32-545:(OI)(CI)R");
      if (encrypts) {
        setMcpToken(token("a"), env);
        expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-a");
        expect(isSealed(fs.readFileSync(mcpTokenStorePath(env)))).toBe(true);
        return;
      }
      expect(() => setMcpToken(token("a"), env)).toThrow(
        /other people may be able to open Omega's home folder/u,
      );
      expect(fs.readdirSync(home)).toEqual([]);
    });

    it("saves in a private folder that hands no rights on to new files", () => {
      fs.mkdirSync(home);
      const sid = /"(S-1-[0-9-]+)"/u.exec(
        spawnSync(path.win32.join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
          encoding: "latin1",
        }).stdout,
      )![1]!;
      icacls(home, "/inheritance:r", "/grant:r", `*${sid}:F`);
      setMcpToken(token("a"), env);
      expect(getMcpToken("a", env)?.accessToken.reveal()).toBe("fixture-a");
    });

    it("does not use a text file that was opened to others", () => {
      setMcpSecret("FIXTURE", "one", env);
      fs.writeFileSync(mcpSecretsPath(env), '{"FIXTURE":"one"}');
      icacls(mcpSecretsPath(env), "/grant", "*S-1-1-0:R");
      expect(() => getMcpSecret("FIXTURE", env)).toThrow(
        /other people may be able to open the file/u,
      );
    });

    it("uses a network folder only for what is encrypted", () => {
      const share = `\\\\localhost\\${home[0]}$${home.slice(2)}`;
      if (encrypts) {
        setMcpSecret("FIXTURE", "one", { OMEGA_HOME: share });
        expect(getMcpSecret("FIXTURE", { OMEGA_HOME: share })).toBe("one");
        expect(isSealed(fs.readFileSync(path.join(home, "mcp-secrets.json")))).toBe(true);
        return;
      }
      expect(() => setMcpSecret("FIXTURE", "one", { OMEGA_HOME: share })).toThrow(
        /home folder is on a network drive/u,
      );
      expect(fs.existsSync(home)).toBe(false);
    });

    it("follows no junction", () => {
      const target = path.join(root, "target");
      fs.mkdirSync(target);
      fs.symlinkSync(target, home, "junction");
      expect(() => setMcpSecret("FIXTURE", "one", env)).toThrow(/is a link/u);
      expect(fs.readdirSync(target)).toEqual([]);
    });

    it("loses nothing when several Omegas save at once", async () => {
      const children = Array.from({ length: 5 }, (_, child) =>
        other(
          `for (let i = 0; i < 4; i += 1) secrets.setMcpSecret("KEY_${child}_" + i, "value");`,
          env,
        ),
      );
      expect(await Promise.all(children.map(ended))).toEqual([0, 0, 0, 0, 0]);
      expect(mcpSecretNames(env)).toHaveLength(20);
      expect(fs.readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });

    it("is not blocked by an Omega that was killed while saving", async () => {
      const file = JSON.stringify(mcpSecretsPath(env));
      const child = other(
        `files.takeTurnsOnWindows(${file}, () => { fs.writeSync(1, "holds\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });`,
        env,
      );
      await said(child);
      child.kill();
      await ended(child);
      setMcpSecret("FIXTURE", "one", env);
      expect(getMcpSecret("FIXTURE", env)).toBe("one");
    });

    it("waits for a program that holds the file for a moment", async () => {
      setMcpSecret("FIXTURE", "one", env);
      const child = other(
        `fs.openSync(${JSON.stringify(mcpSecretsPath(env))}, 0x10000000); fs.writeSync(1, "holds\\n"); setTimeout(() => {}, 700);`,
        env,
      );
      await said(child);
      setMcpSecret("FIXTURE", "two", env);
      expect(getMcpSecret("FIXTURE", env)).toBe("two");
      await ended(child);
    });

    it("leaves the whole old or the whole new file when it is killed while writing", async () => {
      const file = path.join(home, "case.json");
      for (let round = 0; round < 4; round += 1) {
        const child = other(
          `for (let i = 0; ; i += 1) { files.writePrivateFileAtomic(${JSON.stringify(file)}, JSON.stringify({ i, pad: "x".repeat(200000) })); if (i === 1) fs.writeSync(1, "wrote\\n"); }`,
          env,
        );
        await said(child);
        await new Promise((resolve) => {
          setTimeout(resolve, 40 * round);
        });
        child.kill();
        await ended(child);
        expect((JSON.parse(readPrivateFile(file)!) as { pad: string }).pad).toHaveLength(200000);
      }
    });
  },
);
