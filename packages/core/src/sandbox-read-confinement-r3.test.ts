import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMacosSeatbeltProfile,
  classifyProtectedPath,
  deriveSandboxKernelRules,
  isPolicySafePath,
  MACOS_SEATBELT_EXECUTABLE,
  resolveSandboxShellConfinement,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  SANDBOX_SHELL_HOME_SECRETS_READABLE_WARNING,
  validateAgentSpec
} from "./index.js";

// Read confinement r3 (fi-security ACK of r1+r2 with checks C1-C4 and P2s): the credential-store list,
// a store that holds the workspace, a workspace rooted at the home directory, the control-character
// guard, the text-guard sentence, and the operator-only reopen knob.

const HOME = "/Users/someone";
const GIT_AVAILABLE = spawnSync("git", ["--version"]).status === 0;
const seatbelt = { platform: "darwin" as const, hasExecutable: (candidate: string) => candidate === MACOS_SEATBELT_EXECUTABLE };
const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function tempDir(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  created.push(directory);
  return directory;
}

/** The `(deny file-read-data file-write* …)` block of a profile: the store deny. */
function secretDenyBlock(profile: string): string {
  const [, rest] = profile.split("(deny file-read-data file-write*");
  return (rest ?? "").split("\n)")[0]!;
}

const ORIGINAL_STORES = [".ssh", ".aws", ".gnupg", ".config/gcloud"] as const;
const ADDED_STORES = [
  ".kube", ".docker/config.json", ".netrc", ".git-credentials", ".config/gh", ".npmrc", ".pypirc",
  ".cargo/credentials", ".cargo/credentials.toml", ".azure", ".terraform.d", ".config/op", "Library/Keychains",
  ".omega", ".config/omega", ".codex/auth.json", ".claude/.credentials.json",
  ".config/anthropic", ".config/openai", ".vault-token", ".pgpass", ".config/configstore"
] as const;
const SINGLE_FILE_STORES = new Set([
  ".docker/config.json", ".netrc", ".git-credentials", ".npmrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml",
  ".codex/auth.json", ".claude/.credentials.json", ".vault-token", ".pgpass"
]);

/** The stores that the list holds on Windows only. */
const WINDOWS_STORES = process.platform === "win32"
  ? ["gcloud", "GitHub CLI", "gnupg", "terraform.d", "postgresql/pgpass.conf"].map((store) => `AppData/Roaming/${store}`)
  : [];

describe("C1: every home credential store classifies as a secret and is kernel read-denied", () => {
  for (const store of [...ORIGINAL_STORES, ...ADDED_STORES]) {
    it(`${store}: secret by classification, read-denied in the profile`, () => {
      const absolute = path.join(HOME, store);
      expect(classifyProtectedPath(absolute, "/tmp/ws")).toBe("secret");
      expect(classifyProtectedPath(absolute)).toBe("secret");
      expect(classifyProtectedPath(absolute, HOME)).toBe("secret"); // a workspace rooted at home
      const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: HOME, ...seatbelt });
      expect(confinement.kernelRules?.secretPaths).toContain(absolute);
      expect(secretDenyBlock(confinement.profile!)).toContain(`(subpath "${absolute}")`);
      // A policy that names the store itself keeps the same class and the same deny.
      const named = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: HOME, protectedPaths: [absolute], ...seatbelt });
      expect(secretDenyBlock(named.profile!)).toContain(`(subpath "${absolute}")`);
    });
  }
});

describe("store list", () => {
  it("is exactly the four original stores followed by the added ones", () => {
    expect([...SANDBOX_DEFAULT_HOME_SECRET_PATHS]).toEqual([...ORIGINAL_STORES, ...ADDED_STORES, ...WINDOWS_STORES]);
  });

  for (const store of ADDED_STORES) {
    it(`${store}: kernel-denied (${SINGLE_FILE_STORES.has(store) ? "as a file" : "as a directory"}) for a sandbox that names no protected path`, () => {
      const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: HOME, ...seatbelt });
      expect(confinement.active).toBe(true);
      expect(confinement.kernelRules?.secretPaths).toContain(path.join(HOME, store));
      expect(secretDenyBlock(confinement.profile!)).toContain(`(subpath "${path.join(HOME, store)}")`);
      expect(confinement.unconfinedHomeStores).toBeUndefined();
    });
  }

  it("a single-file store that exists as a regular file is denied and not reported; a symlink is reported", async () => {
    const home = await tempDir("omega-r3-files-");
    const elsewhere = await tempDir("omega-r3-elsewhere-");
    await writeFile(path.join(home, ".netrc"), "machine x\n");
    await symlink(path.join(elsewhere, "target"), path.join(home, ".npmrc"));
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: home, ...seatbelt });
    expect(shell.kernelRules?.secretPaths).toContain(path.join(home, ".netrc"));
    expect(shell.kernelRules?.secretPaths).toContain(path.join(home, ".npmrc"));
    expect(shell.unconfinedHomeStores).toEqual([{ store: ".npmrc", reason: "unsafe-path" }]);
  });

  it("a directory store that is a plain file is still reported unsafe", async () => {
    const home = await tempDir("omega-r3-dirasfile-");
    await writeFile(path.join(home, ".kube"), "not a directory\n");
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: home, ...seatbelt });
    expect(shell.unconfinedHomeStores).toEqual([{ store: ".kube", reason: "unsafe-path" }]);
  });
});

describe("C3: isPolicySafePath rejects backslash, newline and every control character", () => {
  const cases: [string, string][] = [
    ["backslash", "\\"], ["newline", "\n"], ["carriage return", "\r"], ["tab", "\t"], ["NUL", "\u0000"], ["escape", "\u001b"],
    ["unit separator", "\u001f"], ["DEL", "\u007f"], ["C1 control NEL", "\u0085"], ["C1 control (first)", "\u0080"], ["C1 control (last)", "\u009f"],
    ["line separator", "\u2028"], ["paragraph separator", "\u2029"], ["double quote", "\""]
  ];
  for (const [name, character] of cases) {
    it(`rejects ${name}`, () => {
      expect(isPolicySafePath(`/Users/alice${character}one/.ssh`)).toBe(false);
      expect(isPolicySafePath(`/Users/someone/.ssh${character}`)).toBe(false);
    });
  }
  it("still accepts ordinary absolute paths, spaces and non-ASCII letters, and rejects relative ones", () => {
    expect(isPolicySafePath("/Users/alice one/.ssh")).toBe(true);
    expect(isPolicySafePath("/Users/aliceøren/.ssh")).toBe(true);
    expect(isPolicySafePath("relative/path")).toBe(false);
  });
});

describe("C4: the store deny comes after every broad allow", () => {
  it("no allow block after the secret deny covers a store that is not a readable secret", () => {
    const rules = deriveSandboxKernelRules({
      root: "/tmp/ws", protectedPaths: [".ssh"], defaultSecretPaths: [path.join(HOME, ".aws")],
      kernelReadableProtectedPaths: [".ssh"], skipTrackedSecretProbe: true
    });
    const profile = buildMacosSeatbeltProfile(["/tmp/ws", "/tmp", HOME], rules);
    const lines = profile.split("\n");
    const denyAt = lines.findIndex((line) => line.startsWith("(deny file-read-data file-write*"));
    const firstBroadAllowAt = lines.findIndex((line) => line === "(allow file-write*");
    expect(firstBroadAllowAt).toBeGreaterThanOrEqual(0);
    expect(denyAt).toBeGreaterThan(firstBroadAllowAt);
    const afterDeny = lines.slice(denyAt);
    const allowsAfter = afterDeny.flatMap((line, index) => (line.startsWith("(allow") ? [afterDeny.slice(index, afterDeny.indexOf(")", index)).join("\n")] : []));
    for (const allow of allowsAfter) {
      expect(allow.startsWith("(allow file-read-data")).toBe(true); // reads of an operator-downgraded secret only
      expect(allow).not.toContain(path.join(HOME, ".aws"));
      expect(allow).not.toContain(`(subpath "${HOME}")`);
    }
    expect(secretDenyBlock(profile)).toContain(path.join(HOME, ".aws"));
  });
});

describe("a workspace rooted at the home directory", () => {
  it.skipIf(!GIT_AVAILABLE)("never lets the home repository's index reopen a store the policy also names", async () => {
    const home = await tempDir("omega-r3-roothome-");
    await mkdir(path.join(home, ".ssh"));
    await writeFile(path.join(home, ".ssh", "id_test"), "KEY\n");
    const git = (...args: string[]) => spawnSync("git", ["-C", home, ...args], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    expect(git("init", "-q").status).toBe(0);
    expect(git("add", "-f", ".ssh/id_test").status).toBe(0);
    const store = path.join(home, ".ssh");
    // The sandbox hands the store over as a default whether or not the policy names it too (chat names it).
    const rules = deriveSandboxKernelRules({ root: home, protectedPaths: [store], defaultSecretPaths: [store] });
    expect(rules.secretPaths).toContain(store);
    expect(rules.readableSecrets).toEqual([]);
    // A secret the policy names that is NOT a default store is still reopened by the index, as before.
    const custom = deriveSandboxKernelRules({ root: home, protectedPaths: [".ssh"] });
    expect(custom.readableSecrets.map((entry) => entry.reason)).toContain("git-tracked");
  });
});

describe("a store that holds the workspace denies its other children", () => {
  async function home(): Promise<string> {
    const directory = await tempDir("omega-r3-holds-");
    await mkdir(path.join(directory, ".ssh", "tools", "ws"), { recursive: true });
    await mkdir(path.join(directory, ".ssh", "tools", "sibling"));
    await mkdir(path.join(directory, ".ssh", "other"));
    await writeFile(path.join(directory, ".ssh", "id_rsa"), "KEY\n");
    await writeFile(path.join(directory, ".ssh", "tools", "note"), "n\n");
    return directory;
  }

  it("denies every child of the store that is not on the way to the workspace, and nothing on that way", async () => {
    const dir = await home();
    const root = path.join(dir, ".ssh", "tools", "ws");
    const shell = resolveSandboxShellConfinement({ root, mode: "auto", homeDirectory: dir, ...seatbelt });
    expect(shell.active).toBe(true);
    const denied = shell.kernelRules!.secretPaths;
    for (const child of [".ssh/id_rsa", ".ssh/other", ".ssh/tools/sibling", ".ssh/tools/note"]) expect(denied, child).toContain(path.join(dir, child));
    for (const way of [".ssh", ".ssh/tools", ".ssh/tools/ws"]) expect(denied, way).not.toContain(path.join(dir, way));
    expect(secretDenyBlock(shell.profile!)).toContain(`(subpath "${path.join(dir, ".ssh", "id_rsa")}")`);
    expect(shell.profile).not.toContain(`(subpath "${path.join(dir, ".ssh")}")`);
    // Still reported: the directory itself and a child created later are not denied.
    expect(shell.unconfinedHomeStores).toEqual([{ store: ".ssh", reason: "holds-workspace" }]);
    // The other stores keep their whole-store deny.
    expect(denied).toContain(path.join(dir, ".aws"));
  });

  it("does the same for an extra writable path inside a store", async () => {
    const dir = await tempDir("omega-r3-extra-");
    await mkdir(path.join(dir, ".aws", "cache"), { recursive: true });
    await writeFile(path.join(dir, ".aws", "credentials"), "k\n");
    const shell = resolveSandboxShellConfinement({
      root: "/tmp/ws", mode: "auto", homeDirectory: dir, extraWritablePaths: [path.join(dir, ".aws", "cache")], ...seatbelt
    });
    expect(shell.kernelRules!.secretPaths).toContain(path.join(dir, ".aws", "credentials"));
    expect(shell.kernelRules!.secretPaths).not.toContain(path.join(dir, ".aws", "cache"));
    expect(shell.kernelRules!.secretPaths).not.toContain(path.join(dir, ".aws"));
    expect(shell.unconfinedHomeStores).toEqual([{ store: ".aws", reason: "holds-workspace" }]);
  });

  it("a workspace that IS the store denies nothing inside it", async () => {
    const dir = await tempDir("omega-r3-isstore-");
    await mkdir(path.join(dir, ".ssh"), { recursive: true });
    await writeFile(path.join(dir, ".ssh", "id_rsa"), "KEY\n");
    const shell = resolveSandboxShellConfinement({ root: path.join(dir, ".ssh"), mode: "auto", homeDirectory: dir, ...seatbelt });
    expect(shell.kernelRules!.secretPaths.some((entry) => entry.startsWith(path.join(dir, ".ssh")))).toBe(false);
    expect(shell.unconfinedHomeStores).toEqual([{ store: ".ssh", reason: "holds-workspace" }]);
  });
});

describe("the text-guard sentence on a host that cannot confine reads", () => {
  it("says what is true: the guard checks only the paths the policy names, and the stores are not among them by default", () => {
    const text = SANDBOX_SHELL_HOME_SECRETS_READABLE_WARNING;
    expect(text).not.toContain("still refuses a command line that names a protected path");
    expect(text).toContain("text guard checks only the protected paths the policy names");
    expect(text).toContain("not among them unless the policy lists them");
    expect(text).toContain("a program that starts another program can reach");
    for (const store of SANDBOX_DEFAULT_HOME_SECRET_PATHS) expect(text).toContain(`~/${store}`);
  });
});

describe("kernelReadableProtectedPaths is operator-only (C2)", () => {
  const spec = (sandbox: Record<string, unknown>) => ({ id: "a", name: "A", instructions: "x", model: "echo", sandbox });
  it("a spec file cannot set it: the validator reports the field", () => {
    const result = validateAgentSpec(spec({ mode: "local", root: ".", kernelReadableProtectedPaths: ["/home/x/.ssh"] }) as never);
    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.path)).toContain("$.sandbox.kernelReadableProtectedPaths");
    expect(result.issues.map((issue) => issue.message).join("\n")).toMatch(/operator/i);
  });
  it("an ordinary local sandbox spec stays valid", () => {
    expect(validateAgentSpec(spec({ mode: "local", root: "." }) as never).ok).toBe(true);
  });
});
