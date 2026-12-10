import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  OmegaRuntime,
  ProviderRegistry,
  deriveSandboxKernelRules,
  describeSandboxConfinement,
  resolveSandboxShellConfinement,
  validateAgentSpec,
  type SandboxShellConfinementInput
} from "./index.js";

// Read confinement r4 (fi-security CHANGES REQUESTED on r3): F1 the spec's sandbox policy (allowed keys,
// no root/TMPDIR/extraWritablePaths in a credential store, the runtime validates before createSandbox),
// F2 a store that holds the workspace (re-plan per command, fail closed), F3 symlinked store children,
// F5 no unprofiled git, and the two probe-exemption P3s. Fixture homes only: never the real ~/.ssh or ~/.aws.

const GIT_AVAILABLE = spawnSync("git", ["--version"]).status === 0;
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const seatbelt = { platform: "darwin" as const, hasExecutable: (candidate: string) => candidate === MACOS_SEATBELT_EXECUTABLE };
const created: string[] = [];
const savedHome = process.env["HOME"];
afterEach(async () => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  for (const directory of created.splice(0)) {
    await chmod(directory, 0o700).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});
async function tempDir(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  created.push(directory);
  return directory;
}
function secretDenyBlock(profile: string): string {
  const [, rest] = profile.split("(deny file-read-data file-write*");
  return (rest ?? "").split("\n)")[0]!;
}
const specWith = (sandbox: Record<string, unknown>) => ({ id: "a", name: "A", instructions: "x", model: "echo", sandbox });
const issuePaths = (spec: unknown): string[] => validateAgentSpec(spec as never).issues.map((issue) => issue.path);

describe("F1: the spec's sandbox policy names only keys of the policy type", () => {
  it("refuses an unknown key by name, never echoing its value", () => {
    const result = validateAgentSpec(specWith({ mode: "local", root: ".", surprise: "SECRET-VALUE-123" }) as never);
    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.path)).toContain("$.sandbox.surprise");
    expect(JSON.stringify(result.issues)).not.toContain("SECRET-VALUE-123");
  });
  it("refuses the local-only keys a spec has no business setting", () => {
    for (const key of ["confineShell", "antiLeak", "extraWritablePaths", "commandApproval"]) {
      expect(issuePaths(specWith({ mode: "local", root: ".", [key]: key === "confineShell" ? "off" : {} })), key).toContain(`$.sandbox.${key}`);
    }
  });
  it("still accepts every key of the policy type", () => {
    const spec = specWith({
      mode: "local", root: ".", network: "none", timeoutMs: 1000, env: { A: "b" }, inheritEnv: false, secretEnv: ["K"],
      commandAllowlist: ["git"], commandDenylist: ["sudo"], maxOutputBytes: 1024
    });
    expect(validateAgentSpec(spec as never).ok).toBe(true);
    expect(validateAgentSpec(specWith({ mode: "local", root: ".", tempDirectory: "shared" }) as never).ok).toBe(true); // documented for an in-process spec
    expect(issuePaths(specWith({ mode: "local", root: ".", tempDirectory: "bogus" }))).toContain("$.sandbox.tempDirectory");
    expect(validateAgentSpec(specWith({ mode: "docker", image: "alpine:3.19", containerWorkspaceRoot: "/workspace" }) as never).ok).toBe(true);
    expect(validateAgentSpec(specWith({ mode: "remote", provider: "e2b", network: "egress", egressAllowlist: ["example.com"] }) as never).ok).toBe(true);
  });
});

describe("F1: root, TMPDIR and extraWritablePaths at or inside a default credential store are refused", () => {
  async function fixtureHome(): Promise<string> {
    const home = await tempDir("omega-r4-home-");
    await mkdir(path.join(home, ".aws", "sub"), { recursive: true });
    process.env["HOME"] = home;
    return home;
  }
  it("root inside ~/.aws, at ~/.aws, or reaching it through a symlink", async () => {
    const home = await fixtureHome();
    const link = path.join(await tempDir("omega-r4-link-"), "ws");
    await symlink(path.join(home, ".aws"), link);
    for (const root of [path.join(home, ".aws"), path.join(home, ".aws", "sub"), path.join(home, ".aws", "not-yet-created"), link]) {
      expect(issuePaths(specWith({ mode: "local", root })), root).toContain("$.sandbox.root");
    }
  });
  it("env.TMPDIR inside ~/.aws", async () => {
    const home = await fixtureHome();
    expect(issuePaths(specWith({ mode: "local", root: ".", env: { TMPDIR: path.join(home, ".aws", "tmp") } }))).toContain("$.sandbox.env.TMPDIR");
  });
  it("every extraWritablePaths entry inside ~/.aws (besides the key being refused)", async () => {
    const home = await fixtureHome();
    const paths = issuePaths(specWith({ mode: "local", root: ".", extraWritablePaths: ["/tmp/ok", path.join(home, ".aws", "cache")] }));
    expect(paths).toContain("$.sandbox.extraWritablePaths[1]");
    expect(paths).not.toContain("$.sandbox.extraWritablePaths[0]");
  });
  it("a single-file store (~/.netrc) and a lookalike (~/.awsome) are told apart", async () => {
    const home = await fixtureHome();
    expect(issuePaths(specWith({ mode: "local", root: path.join(home, ".netrc") }))).toContain("$.sandbox.root");
    expect(issuePaths(specWith({ mode: "local", root: path.join(home, ".awsome") }))).not.toContain("$.sandbox.root");
    expect(issuePaths(specWith({ mode: "local", root: home }))).not.toContain("$.sandbox.root");
    expect(issuePaths(specWith({ mode: "local", root: "." }))).not.toContain("$.sandbox.root");
  });
  it("never names the path it refused", async () => {
    const home = await fixtureHome();
    const result = validateAgentSpec(specWith({ mode: "local", root: path.join(home, ".aws") }) as never);
    expect(JSON.stringify(result.issues)).not.toContain(home);
  });
});

describe("F1: the default runtime path validates the spec's sandbox before createSandbox", () => {
  const agentWith = (sandbox: Record<string, unknown>) => ({ id: "a", name: "A", instructions: "x", model: "echo", sandbox }) as never;
  const factory = () => new OmegaRuntime({ providers: new ProviderRegistry() }).sandboxFactory;
  it("refuses an unknown key (createSandbox alone would ignore it)", async () => {
    await expect(Promise.resolve().then(() => factory()(agentWith({ mode: "none", surprise: 1 }), { input: "x" } as never, {} as never))).rejects.toThrow(/sandbox/i);
  });
  it("refuses a root inside a credential store", async () => {
    const home = await tempDir("omega-r4-rt-");
    process.env["HOME"] = home;
    await expect(Promise.resolve().then(() => factory()(agentWith({ mode: "local", root: path.join(home, ".aws") }), { input: "x" } as never, {} as never))).rejects.toThrow(/credential store/i);
  });
  it("leaves a valid spec alone, and an operator's own sandboxFactory is not validated", async () => {
    const ok = await factory()(agentWith({ mode: "none" }), { input: "x" } as never, {} as never);
    expect(ok.mode).toBe("none");
    const own = new OmegaRuntime({ providers: new ProviderRegistry(), sandboxFactory: () => new LocalSandbox({ mode: "local", root: tmpdir(), confineShell: "off" }) }).sandboxFactory;
    await expect(Promise.resolve(own(agentWith({ mode: "none", surprise: 1 }), { input: "x" } as never, {} as never))).resolves.toBeDefined();
  });
});

describe("F2: a store that holds the workspace fails closed and is re-planned per command", () => {
  async function holdsHome(extra?: (home: string) => Promise<void>): Promise<{ home: string; root: string }> {
    const home = await tempDir("omega-r4-holds-");
    await mkdir(path.join(home, ".ssh", "tools", "ws"), { recursive: true });
    await writeFile(path.join(home, ".ssh", "id_rsa"), "KEY\n");
    await extra?.(home);
    return { home, root: path.join(home, ".ssh", "tools", "ws") };
  }
  const plan = (home: string, root: string, mode: "auto" | "required" = "auto", more: Partial<SandboxShellConfinementInput> = {}) =>
    resolveSandboxShellConfinement({ root, mode, homeDirectory: home, ...seatbelt, ...more });

  it("a child created after the first command is denied for the second", async () => {
    const { home, root } = await holdsHome();
    class SeamSandbox extends LocalSandbox {
      protected override planShellConfinement(input: SandboxShellConfinementInput) {
        return super.planShellConfinement({ ...input, ...seatbelt, homeDirectory: home });
      }
    }
    const sandbox = new SeamSandbox({ mode: "local", root, confineShell: "auto" });
    const secretsAfter = async () => {
      await sandbox.run({ command: "true" }).catch(() => undefined); // spawning sandbox-exec fails off macOS; the plan is what is read
      return sandbox.describeConfinement().shell.kernelRules?.secretPaths ?? [];
    };
    expect(await secretsAfter()).not.toContain(path.join(home, ".ssh", "id_new"));
    await writeFile(path.join(home, ".ssh", "id_new"), "NEW\n"); // ssh-keygen during the session
    expect(await secretsAfter()).toContain(path.join(home, ".ssh", "id_new"));
    await sandbox.dispose();
  });

  it("over 512 children: required refuses with a fixed value-free message, auto warns and reports", async () => {
    const { home, root } = await holdsHome(async (h) => {
      for (let index = 0; index < 600; index += 1) await writeFile(path.join(h, ".ssh", `k${index}`), "x");
    });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const required = plan(home, root, "required");
    expect(required.active).toBe(false);
    expect(required.inactiveReason).toContain("~/.ssh");
    expect(required.inactiveReason).not.toContain(home);
    const auto = plan(home, root);
    expect(auto.active).toBe(true);
    expect(auto.unconfinedHomeStores).toContainEqual({ store: ".ssh", reason: "holds-workspace-unlisted" });
    const report = describeSandboxConfinement({ sandboxMode: "local", root, fileToolWritableRoots: [root], fileToolReadRoots: [root], shell: auto });
    const line = report.shell.warnings.find((warning) => warning.includes("reads inside it are not confined"))!;
    expect(line).toContain("~/.ssh");
    expect(line).not.toContain(home);
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]![0])).not.toContain(home);
  });

  it.skipIf(IS_ROOT)("a directory that cannot be listed: required refuses, auto warns", async () => {
    const { home, root } = await holdsHome();
    const tools = path.join(home, ".ssh", "tools");
    await chmod(tools, 0o100); // searchable, not listable
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      expect(plan(home, root, "required").active).toBe(false);
      expect(plan(home, root).unconfinedHomeStores).toContainEqual({ store: ".ssh", reason: "holds-workspace-unlisted" });
    } finally {
      await chmod(tools, 0o700);
    }
  });

  it("an entry name the profile cannot express: required refuses, auto warns", async () => {
    const { home, root } = await holdsHome(async (h) => {
      await writeFile(path.join(h, ".ssh", "odd\nname"), "x");
    });
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    expect(plan(home, root, "required").active).toBe(false);
    expect(plan(home, root).unconfinedHomeStores).toContainEqual({ store: ".ssh", reason: "holds-workspace-unlisted" });
  });

  it("a fully listed store still reports only holds-workspace and stays active under required", async () => {
    const { home, root } = await holdsHome();
    const required = plan(home, root, "required");
    expect(required.active).toBe(true);
    expect(required.unconfinedHomeStores).toEqual([{ store: ".ssh", reason: "holds-workspace" }]);
  });
});

describe("F3: a symlinked child of a store is denied at its target too", () => {
  it("~/.ssh/id_rsa -> a file outside the store: denied at the link and at the target", async () => {
    const home = await tempDir("omega-r4-link-home-");
    const outside = await tempDir("omega-r4-outside-");
    await mkdir(path.join(home, ".ssh"));
    await writeFile(path.join(outside, "real_key"), "KEY\n");
    await symlink(path.join(outside, "real_key"), path.join(home, ".ssh", "id_rsa"));
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: home, ...seatbelt });
    expect(shell.kernelRules!.secretPaths).toContain(path.join(home, ".ssh"));
    expect(shell.kernelRules!.secretPaths).toContain(path.join(outside, "real_key"));
    expect(secretDenyBlock(shell.profile!)).toContain(`(subpath "${path.join(outside, "real_key")}")`);
    expect(shell.unconfinedHomeStores).toBeUndefined();
  });
  it("a symlinked directory child, in any directory store, and one nested below the top level", async () => {
    const home = await tempDir("omega-r4-link-dir-");
    const outside = await tempDir("omega-r4-outside-dir-");
    await mkdir(path.join(home, ".kube", "nested"), { recursive: true });
    await symlink(outside, path.join(home, ".kube", "nested", "cache"));
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: home, ...seatbelt });
    expect(shell.kernelRules!.secretPaths).toContain(outside);
  });
  it("a dangling link, or one whose target holds the workspace, is reported with a warning that names the case", async () => {
    const home = await tempDir("omega-r4-link-bad-");
    await mkdir(path.join(home, ".aws"));
    await symlink(path.join(home, "missing-target"), path.join(home, ".aws", "dangling"));
    await symlink("/tmp", path.join(home, ".aws", "to-tmp"));
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: home, ...seatbelt });
    expect(shell.kernelRules!.secretPaths).not.toContain("/tmp");
    expect(shell.unconfinedHomeStores).toContainEqual({ store: ".aws", reason: "unresolved-symlink" });
    const report = describeSandboxConfinement({ sandboxMode: "local", root: "/tmp/ws", fileToolWritableRoots: ["/tmp/ws"], fileToolReadRoots: ["/tmp/ws"], shell });
    const line = report.shell.warnings.find((warning) => warning.includes("~/.aws"))!;
    expect(line).toMatch(/symlink/);
    expect(line).not.toContain(home);
  });
});

describe("the probe exemption compares canonical paths and covers files and parents of a store", () => {
  async function repo(files: string[]): Promise<string> {
    const home = await tempDir("omega-r4-probe-");
    for (const file of files) {
      await mkdir(path.dirname(path.join(home, file)), { recursive: true });
      await writeFile(path.join(home, file), "x\n");
    }
    const git = (...args: string[]) => spawnSync("git", ["-C", home, ...args], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    expect(git("init", "-q").status).toBe(0);
    expect(git("add", "-f", ...files).status).toBe(0);
    return home;
  }
  it.skipIf(!GIT_AVAILABLE)("a store handed over through a symlinked spelling is still never probed", async () => {
    const home = await repo([".ssh/id_test"]);
    const linkParent = await tempDir("omega-r4-spelling-");
    const spelling = path.join(linkParent, "home");
    await symlink(home, spelling);
    const rules = deriveSandboxKernelRules({ root: home, protectedPaths: [".ssh"], defaultSecretPaths: [path.join(spelling, ".ssh")] });
    expect(rules.readableSecrets).toEqual([]);
  });
  it.skipIf(!GIT_AVAILABLE)("an entry naming one file inside a store is never probed", async () => {
    const home = await repo([".ssh/id_test"]);
    const rules = deriveSandboxKernelRules({ root: home, protectedPaths: [".ssh/id_test"], defaultSecretPaths: [path.join(home, ".ssh")] });
    expect(rules.readableSecrets).toEqual([]);
  });
  it.skipIf(!GIT_AVAILABLE)("an entry naming a parent of a store (.config) is never probed", async () => {
    const home = await repo([".config/gcloud/credentials.db"]);
    const rules = deriveSandboxKernelRules({ root: home, protectedPaths: [".config"], defaultSecretPaths: [path.join(home, ".config", "gcloud")] });
    expect(rules.readableSecrets).toEqual([]);
  });
});

describe("F5: the tracked-secret git probe never runs unprofiled", () => {
  it.skipIf(!GIT_AVAILABLE)("a root whose plan cannot be profiled runs no git at all", async () => {
    const base = await tempDir("omega-r4-unprofiled-");
    const root = path.join(base, "ws\nodd"); // not expressible in the profile: the plan fails closed
    await mkdir(path.join(root, ".git"), { recursive: true });
    await mkdir(path.join(root, ".ssh"), { recursive: true });
    const bin = path.join(base, "bin");
    const marker = path.join(base, "git-ran");
    await mkdir(bin);
    await writeFile(path.join(bin, "git"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${bin}${path.delimiter}${savedPath ?? ""}`;
    try {
      const shell = resolveSandboxShellConfinement({ root, mode: "auto", protectedPaths: [".ssh"], homeDirectory: base, ...seatbelt });
      expect(shell.active).toBe(false);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
    expect(spawnSync("test", ["-e", marker]).status).not.toBe(0);
  });
});
