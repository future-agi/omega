import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSpec } from "./types.js";
import {
  createAgentBuilderFirstRunProof,
  createAgentWorkflowFromSpec,
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  describeSandboxConfinement,
  deriveSandboxKernelRules,
  resolveSandboxShellConfinement
} from "./index.js";

// Known issue "LocalSandbox never confines shell reads": a confined command could read any file its
// OS user can, the user's credentials in the home directory included, unless the policy happened to
// name them in `antiLeak.forbiddenPaths` (chat does; a plain LocalSandbox did not). Now the macOS
// kernel denies reads of the home directory's credential stores for every confined LocalSandbox, and a
// host that cannot confine reads says so in the report.

const HOME = "/Users/someone";
const GIT_AVAILABLE = spawnSync("git", ["--version"]).status === 0;
const seatbelt = { platform: "darwin" as const, hasExecutable: (candidate: string) => candidate === MACOS_SEATBELT_EXECUTABLE };

describe("the home directory's credential stores, under macOS confinement", () => {
  it("are kernel read-denied for a sandbox whose policy names no protected path", () => {
    const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: HOME, ...seatbelt });
    expect(confinement.active).toBe(true);
    for (const entry of [".ssh", ".aws", ".gnupg", ".config/gcloud"]) {
      expect(confinement.kernelRules?.secretPaths).toContain(path.join(HOME, entry));
      expect(confinement.profile).toContain(`(subpath "${path.join(HOME, entry)}")`);
    }
    const secretBlock = confinement.profile!.split("(deny file-read-data file-write*")[1]!.split("\n)")[0]!;
    expect(secretBlock).toContain(`(subpath "${HOME}/.ssh")`);
  });

  it("starts with the four original stores in SANDBOX_DEFAULT_HOME_SECRET_PATHS (the full list is tested in sandbox-read-confinement-r3)", () => {
    expect([...SANDBOX_DEFAULT_HOME_SECRET_PATHS].slice(0, 4)).toEqual([".ssh", ".aws", ".gnupg", ".config/gcloud"]);
  });

  it("can be downgraded one by one with kernelReadableProtectedPaths, keeping the write deny", () => {
    const confinement = resolveSandboxShellConfinement({
      root: "/tmp/ws", mode: "auto", homeDirectory: HOME, kernelReadableProtectedPaths: [path.join(HOME, ".aws")], ...seatbelt
    });
    expect(confinement.kernelRules?.readableSecrets.map((entry) => entry.path)).toContain(path.join(HOME, ".aws"));
    expect(confinement.kernelRules?.secretPaths).toContain(path.join(HOME, ".aws"));
    expect(confinement.kernelRules?.readableSecrets.map((entry) => entry.path)).not.toContain(path.join(HOME, ".ssh"));
  });

  it("does not repeat a store the policy already names", () => {
    const confinement = resolveSandboxShellConfinement({
      root: "/tmp/ws", mode: "auto", homeDirectory: HOME, protectedPaths: [path.join(HOME, ".ssh")], ...seatbelt
    });
    expect(confinement.kernelRules?.secretPaths.filter((entry) => entry === path.join(HOME, ".ssh"))).toHaveLength(1);
  });

  it("reports a store whose path the profile cannot express as not confined, and still turns confinement on", () => {
    const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: "/Users/alice\"ird", ...seatbelt });
    expect(confinement.active).toBe(true);
    expect(confinement.kernelRules?.secretPaths.some((entry) => entry.includes("alice\"ird"))).toBe(false);
    expect(confinement.unconfinedHomeStores).toEqual(
      SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((store) => ({ store, reason: "unsafe-path" }))
    );
    const report = describeSandboxConfinement({
      sandboxMode: "local", root: "/tmp/ws", fileToolWritableRoots: ["/tmp/ws"], fileToolReadRoots: ["/tmp/ws"], shell: confinement
    });
    expect(report.shell.unconfinedHomeStores).toEqual(confinement.unconfinedHomeStores);
    expect(report.shell.warnings.join("\n")).toContain("~/.ssh is NOT kernel-denied");
    expect(JSON.stringify(report.shell.unconfinedHomeStores)).not.toContain("we\"ird");
  });

  it("are named in the confinement report", () => {
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: HOME, ...seatbelt });
    const report = describeSandboxConfinement({
      sandboxMode: "local", root: "/tmp/ws", fileToolWritableRoots: ["/tmp/ws"], fileToolReadRoots: ["/tmp/ws"], shell
    });
    expect(report.summary).toContain(`${HOME}/.ssh`);
  });
});

describe("the home stores hold in the edge cases", () => {
  it("covers the account's own home too when HOME points elsewhere", () => {
    const saved = process.env["HOME"];
    process.env["HOME"] = "/tmp/omega-not-the-real-home";
    try {
      const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", ...seatbelt });
      expect(confinement.kernelRules?.secretPaths).toContain("/tmp/omega-not-the-real-home/.ssh");
      expect(confinement.kernelRules?.secretPaths).toContain(path.join(userInfo().homedir, ".ssh"));
    } finally {
      if (saved === undefined) delete process.env["HOME"];
      else process.env["HOME"] = saved;
    }
  });

  it("leaves out a store that holds the workspace, and keeps the others", () => {
    const confinement = resolveSandboxShellConfinement({ root: path.join(HOME, ".ssh", "tools"), mode: "auto", homeDirectory: HOME, ...seatbelt });
    expect(confinement.active).toBe(true);
    expect(confinement.kernelRules?.secretPaths).not.toContain(path.join(HOME, ".ssh"));
    expect(confinement.kernelRules?.secretPaths).toContain(path.join(HOME, ".aws"));
  });

  it.skipIf(!GIT_AVAILABLE)("never lets a workspace's git index reopen a home store (needs git on PATH)", async () => {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), "omega-readconfine-home-")));
    created.push(home);
    await mkdir(path.join(home, ".ssh"));
    await writeFile(path.join(home, ".ssh", "id_test"), "KEY\n");
    const git = (...args: string[]) => spawnSync("git", ["-C", home, ...args], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    expect(git("init", "-q").status).toBe(0);
    git("add", "-f", ".ssh/id_test");
    const rules = deriveSandboxKernelRules({ root: home, defaultSecretPaths: [path.join(home, ".ssh")] });
    expect(rules.secretPaths).toContain(path.join(home, ".ssh"));
    expect(rules.readableSecrets).toEqual([]);
    const downgraded = deriveSandboxKernelRules({ root: home, defaultSecretPaths: [path.join(home, ".ssh")], kernelReadableProtectedPaths: [path.join(home, ".ssh")] });
    expect(downgraded.readableSecrets.map((entry) => entry.reason)).toContain("operator-downgrade");
  });
});

describe("a home store the kernel cannot deny is reported, never dropped in silence", () => {
  const reportFor = (shell: ReturnType<typeof resolveSandboxShellConfinement>, root: string) => describeSandboxConfinement({
    sandboxMode: "local", root, fileToolWritableRoots: [root], fileToolReadRoots: [root], shell
  });

  it("names a store that holds the workspace: kind and reason only, no path", () => {
    const root = path.join(HOME, ".ssh", "tools");
    const shell = resolveSandboxShellConfinement({ root, mode: "auto", homeDirectory: HOME, ...seatbelt });
    expect(shell.unconfinedHomeStores).toEqual([{ store: ".ssh", reason: "holds-workspace" }]);
    const report = reportFor(shell, root);
    expect(report.shell.unconfinedHomeStores).toEqual([{ store: ".ssh", reason: "holds-workspace" }]);
    const line = report.shell.warnings.find((warning) => warning.includes("~/.ssh is NOT kernel-denied"));
    expect(line).toContain("holds the workspace");
    expect(line).not.toContain(HOME);
    expect(report.summary).toContain("~/.ssh NOT kernel-denied");
  });

  it("reports nothing when every store is denied", () => {
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: HOME, ...seatbelt });
    expect(shell.unconfinedHomeStores).toBeUndefined();
    const report = reportFor(shell, "/tmp/ws");
    expect(report.shell.unconfinedHomeStores).toBeUndefined();
    expect(report.shell.warnings.join("\n")).not.toContain("NOT kernel-denied");
  });

  it("reports a store that is a symlink, or not a directory, as not confined, and keeps denying its path", async () => {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), "omega-readconfine-unsafe-")));
    const elsewhere = await realpath(await mkdtemp(path.join(tmpdir(), "omega-readconfine-elsewhere-")));
    created.push(home, elsewhere);
    await symlink(elsewhere, path.join(home, ".ssh"));
    await writeFile(path.join(home, ".aws"), "not a directory\n");
    await mkdir(path.join(home, ".gnupg"));
    const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: home, ...seatbelt });
    expect(shell.active).toBe(true);
    expect(shell.unconfinedHomeStores).toEqual([
      { store: ".ssh", reason: "unsafe-path" },
      { store: ".aws", reason: "unsafe-path" }
    ]);
    // Reporting never widens access: the stores the policy could already express stay denied.
    expect(shell.kernelRules?.secretPaths).toContain(path.join(home, ".gnupg"));
    expect(shell.kernelRules?.secretPaths).toContain(path.join(home, ".ssh"));
  });
});

describe("a host that cannot confine reads says so", () => {
  for (const platform of ["linux", "win32"] as const) {
    it(`on ${platform}: readConfinement unenforced, and the summary and warnings say reads are not confined`, () => {
      const shell = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", homeDirectory: HOME, platform });
      const report = describeSandboxConfinement({
        sandboxMode: "local", root: "/tmp/ws", fileToolWritableRoots: ["/tmp/ws"], fileToolReadRoots: ["/tmp/ws"], shell
      });
      expect(report.shell.readConfinement).toBe("unenforced");
      expect(report.summary).toMatch(/can read AND write outside these roots/);
      expect(report.shell.warnings.join(" ")).toContain(`your home directory's credentials (${SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((store) => `~/${store}`).join(", ")}) included`);
      const homeWarning = report.shell.warnings.find((warning) => warning.includes("your home directory's credentials"))!;
      expect(homeWarning).toContain("The kernel confines no read on this host");
      expect(homeWarning).toContain("text guard checks only the protected paths the policy names");
      expect(homeWarning).toContain("a program that starts another program can reach any of them");
    });
  }
});

describe("the first-run checklist's sandbox posture", () => {
  const agent = (sandbox: AgentSpec["sandbox"]): AgentSpec => ({ id: "desk", name: "Desk", instructions: "x", model: "echo", tools: ["file_read"], sandbox });
  const posture = (spec: AgentSpec) => createAgentBuilderFirstRunProof(spec, createAgentWorkflowFromSpec(spec)).items.find((item) => item.id === "sandbox-posture")!;

  it("says a local sandbox's shell reads are not confined, never claiming otherwise", () => {
    const local = posture(agent({ mode: "local", root: ".omega/workspace", network: "full", timeoutMs: 60000 }));
    expect(local.status).toBe("ready");
    expect(local.next).toContain(
      `A local sandbox's shell commands can read files outside the workspace: only macOS shell confinement denies the home directory's credential stores (${SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((store) => `~/${store}`).join(", ")}).`
    );
  });

  it("says nothing of the kind for a docker sandbox", () => {
    expect(posture(agent({ mode: "docker", image: "alpine:3.19", root: ".omega/workspace" })).next).not.toContain("shell commands can read");
  });
});

const SEATBELT = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe.runIf(SEATBELT)("live, under macOS confinement", () => {
  it("a command cannot read the real home's .ssh, while the workspace and toolchains still work", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-readconfine-")));
    created.push(root);
    await writeFile(path.join(root, "notes.txt"), "workspace\n");
    const home = (await import("node:os")).homedir();
    const sshDir = path.join(home, ".ssh");
    const probe = path.join(sshDir, `omega-readconfine-probe-${process.pid}`);
    await mkdir(sshDir, { recursive: true, mode: 0o700 });
    await writeFile(probe, "SECRET-MARKER\n", { mode: 0o600 });
    try {
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "required" });
      const read = await sandbox.run({ command: "cat", args: [probe] });
      expect(read.exitCode).not.toBe(0);
      expect(read.stdout).not.toContain("SECRET-MARKER");
      const work = await sandbox.run({ command: "bash", args: ["-c", "cat notes.txt && node -v && git --version"] });
      expect(work.exitCode, work.stderr).toBe(0);
      expect(work.stdout).toContain("workspace");
      await sandbox.dispose();
    } finally {
      await rm(probe, { force: true });
    }
    expect(spawnSync("true").status).toBe(0);
  });
});
