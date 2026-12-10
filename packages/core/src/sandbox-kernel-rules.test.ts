/**
 * Kernel rules that keep protected paths where the rules name them (anchors), measured with REAL
 * `sandbox-exec` on darwin (skipped elsewhere: no mechanism, nothing to measure). Every enforcement
 * case runs in a throwaway `git init` fixture with HOME, XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL pointed
 * at a fresh temp dir, so nothing here can touch the real ~/.gitconfig or shell configuration.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  applySandboxShellConfinement,
  buildMacosSeatbeltProfile,
  deriveSandboxKernelRules,
  describeKernelRules,
  readableSecretEntries,
  resolveSandboxShellConfinement,
  type SandboxShellConfinement
} from "./index.js";

const DENYLIST = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
const PROTECTED = [".git", ".env", ".ssh", "secrets", ".omega"];
/** Chat's policy plus a custom entry: an unknown name is a secret (fail closed), like `.ssh`. */
const PROTECTED_WITH_CUSTOM = [...PROTECTED, "creds"];

describe("anchors: the directories that hold a protected path cannot be renamed away", () => {
  it("anchors the root and every ancestor inside a writable root; nothing outside, nothing inside", () => {
    const rules = deriveSandboxKernelRules({
      root: "/private/tmp/a/b/ws",
      protectedPaths: [...PROTECTED, "config/keys"],
      writableRoots: ["/private/tmp/a/b/ws", "/private/tmp"]
    });
    expect(rules.anchoredPaths).toEqual([
      "/private/tmp",
      "/private/tmp/a",
      "/private/tmp/a/b",
      "/private/tmp/a/b/ws",
      "/private/tmp/a/b/ws/config"
    ]);
    // A workspace outside scratch space: only the root is inside a writable root.
    const home = deriveSandboxKernelRules({ root: "/Users/someone/proj", protectedPaths: PROTECTED, writableRoots: ["/Users/someone/proj", "/private/tmp"] });
    expect(home.anchoredPaths).toEqual(["/Users/someone/proj"]);
    // No protected paths, no anchors: the profile stays the plain write sandbox.
    expect(deriveSandboxKernelRules({ root: "/Users/someone/proj", writableRoots: ["/Users/someone/proj"] }).anchoredPaths).toEqual([]);
  });

  it("anchors the realpath too, the path the kernel matches", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "omega-anchor-real-"));
    try {
      const root = path.join(base, "ws");
      await mkdir(root);
      const rules = deriveSandboxKernelRules({ root, protectedPaths: [".env"], writableRoots: [await realpath(tmpdir())] });
      expect(rules.anchoredPaths).toContain(await realpath(root));
      expect(rules.anchoredPaths).toContain(await realpath(base));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("emits the anchors as unlink-only literals after the write allowance, and the receipt names them", () => {
    const rules = deriveSandboxKernelRules({ root: "/private/tmp/ws", protectedPaths: PROTECTED, commandDenylist: DENYLIST, writableRoots: ["/private/tmp/ws"] });
    const profile = buildMacosSeatbeltProfile(["/private/tmp/ws"], rules);
    const anchorBlock = profile.slice(profile.indexOf("(deny file-write-unlink"));
    expect(profile.indexOf("(deny file-write-unlink")).toBeGreaterThan(profile.indexOf("(allow file-write*"));
    expect(anchorBlock).toContain('(literal "/private/tmp/ws")');
    // Literal, never subpath: the directory node is anchored, its contents stay writable.
    expect(anchorBlock.slice(0, anchorBlock.indexOf(")\n"))).not.toContain("subpath");
    expect(describeKernelRules(rules, "/private/tmp/ws")).toContain("no move or delete: the workspace root");
  });
});

describe("readable secrets: git-tracked and operator-downgraded reads are restored, writes stay denied", () => {
  it("does not restore anything when there is no repo (fail closed)", () => {
    const rules = deriveSandboxKernelRules({ root: "/private/tmp/no-such-ws", protectedPaths: PROTECTED_WITH_CUSTOM });
    expect(rules.readableSecrets).toEqual([]);
  });

  it("restores reads of git-tracked SECRET files, keeps them in secretPaths (write still denied); toolchain config is never probed", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "omega-tracked-"));
    try {
      const root = path.join(base, "ws");
      await mkdir(root);
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, GIT_CONFIG_GLOBAL: path.join(base, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.test" };
      const git = (...a: string[]) => spawnSync("git", ["-C", root, ...a], { env, encoding: "utf8" });
      expect(spawnSync("git", ["init", "-q", root], { env }).status).toBe(0);
      await writeFile(path.join(root, "creds"), "COMMITTED=1\n");
      await mkdir(path.join(root, ".ssh"));
      await writeFile(path.join(root, ".ssh", "config"), "Host example\n");
      await writeFile(path.join(root, ".env"), "PORT=3000\n");
      expect(git("add", "creds", ".ssh/config", ".env").status).toBe(0);
      expect(git("commit", "-qm", "init").status).toBe(0);
      const rules = deriveSandboxKernelRules({ root, protectedPaths: [...PROTECTED_WITH_CUSTOM, "vault"] });
      const entries = readableSecretEntries(rules);
      expect(entries).toEqual([
        { entry: ".ssh", reason: "git-tracked" },
        { entry: "creds", reason: "git-tracked" }
      ]);
      // Still fully in the deny list — the allow-read override, not removal, is what restores reads.
      expect(rules.secretPaths).toContain(path.join(root, "creds"));
      expect(rules.readableSecrets.some((entry) => entry.path === path.join(root, "creds"))).toBe(true);
      // An untracked secret is not restored.
      expect(entries.some((entry) => entry.entry === "vault")).toBe(false);
      // A tracked .env is toolchain config: readable anyway, so it never needs (or gets) a restore.
      expect(rules.toolchainConfigPaths).toContain(path.join(root, ".env"));
      expect(rules.secretPaths).not.toContain(path.join(root, ".env"));
      expect(rules.readableSecrets.some((entry) => entry.entry === ".env")).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("restores an operator-downgraded secret, and ignores an entry that is not a SECRET protected path", () => {
    const rules = deriveSandboxKernelRules({
      root: "/private/tmp/ws", protectedPaths: PROTECTED_WITH_CUSTOM,
      // .env is toolchain config (readable already), .git is history/state, the last is not protected.
      kernelReadableProtectedPaths: ["creds", ".env", ".git", "not-protected"]
    });
    expect(readableSecretEntries(rules)).toEqual([{ entry: "creds", reason: "operator-downgrade" }]);
  });

  it("the tracked-secret probe is not a launcher: a repo's core.fsmonitor cannot run on the index read", async () => {
    // The probe runs `git` against the WORKSPACE's own .git/config; core.fsmonitor execs a program on
    // an index read. It must not fire — even without a kernel (the env/arg hardening carries it).
    const base = await mkdtemp(path.join(tmpdir(), "omega-fsmonitor-"));
    try {
      const root = path.join(base, "ws");
      await mkdir(root);
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, GIT_CONFIG_GLOBAL: path.join(base, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.test" };
      const git = (...a: string[]) => spawnSync("git", ["-C", root, ...a], { env, encoding: "utf8" });
      expect(spawnSync("git", ["init", "-q", root], { env }).status).toBe(0);
      await writeFile(path.join(root, "creds"), "COMMITTED=1\n");
      expect(git("add", "creds").status).toBe(0);
      expect(git("commit", "-qm", "init").status).toBe(0);
      const marker = path.join(base, "FSMONITOR-RAN");
      await writeFile(path.join(root, "hook.sh"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      expect(git("config", "core.fsmonitor", path.join(root, "hook.sh")).status).toBe(0);
      const rules = deriveSandboxKernelRules({ root, protectedPaths: PROTECTED_WITH_CUSTOM });
      expect(existsSync(marker)).toBe(false); // the hook did not run…
      expect(readableSecretEntries(rules).some((entry) => entry.entry === "creds")).toBe(true); // …and creds was still found
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

const seatbeltHost = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);

describe.skipIf(!seatbeltHost)("anchors on this host (real sandbox-exec; skipped where there is no mechanism)", () => {
  let base = "";
  let root = "";
  let env: Record<string, string> = {};
  let plan: SandboxShellConfinement;

  const confined = (line: string) => {
    const wrapped = applySandboxShellConfinement(plan, "sh", ["-c", line]);
    const result = spawnSync(wrapped.command, [...wrapped.args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  beforeAll(async () => {
    // Under tmpdir() on purpose: the fixture's own ancestors sit inside a writable scratch root, the
    // case where anchoring only the root would not be enough.
    base = await mkdtemp(path.join(tmpdir(), "omega-kernel-anchor-"));
    const home = path.join(base, "home");
    root = path.join(base, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(root, { recursive: true });
    await mkdir(path.join(base, "sibling"));
    env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0"
    };
    expect(spawnSync("git", ["init", "-q"], { cwd: root, env }).status).toBe(0);
    await writeFile(path.join(root, ".env"), "ANCHOR-FIXTURE=1\n");
    await writeFile(path.join(root, "notes.txt"), "normal\n");
    plan = resolveSandboxShellConfinement({ root, mode: "required", protectedPaths: PROTECTED, commandDenylist: DENYLIST });
    expect(plan.active).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("sandbox-exec accepts the profile with anchors", () => {
    expect(confined("true").status).toBe(0);
  });

  it("the workspace root cannot be renamed or removed, whatever the destination", () => {
    for (const line of [`mv "${root}" "${base}/moved"`, `mv "${root}" "${tmpdir()}/omega-anchor-moved-$$"`, `rmdir "${root}"`]) {
      const out = confined(line);
      expect(out.status, line).not.toBe(0);
      expect(out.stderr, line).toMatch(/Operation not permitted/);
    }
    expect(existsSync(path.join(root, ".env"))).toBe(true);
    expect(existsSync(path.join(base, "moved"))).toBe(false);
  });

  it("nor can a scratch-space ancestor that holds it; an unrelated sibling still can", () => {
    const out = confined(`mv "${base}" "${base}-moved"`);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toMatch(/Operation not permitted/);
    expect(existsSync(root)).toBe(true);
    expect(confined(`mv "${base}/sibling" "${base}/sibling2" && mv "${base}/sibling2" "${base}/sibling"`).status).toBe(0);
  });

  it("through LocalSandbox.run (the product spawn), a node -e rename of the root is refused and the root stays put", async () => {
    // The text guard cannot see inside `node -e`, so this reaches the kernel exactly as a model's
    // shell call would. The rename is the first step of every relocation; refusing it is the fix.
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env,
      commandDenylist: DENYLIST,
      antiLeak: { forbiddenPaths: PROTECTED, commandMutationMetadataOnlyPaths: [".git/objects", ".omega"] },
      confineShell: "required"
    });
    const out = await sandbox.run({
      command: "node",
      args: ["-e", "require('fs').renameSync(process.cwd(), require('path').join(require('os').tmpdir(), 'omega-anchor-node-' + process.pid))"]
    });
    expect(out.exitCode).not.toBe(0);
    expect(out.stderr).toMatch(/EPERM|operation not permitted/i);
    expect(existsSync(path.join(root, ".env"))).toBe(true);
  });

  it("everything inside the root stays writable: create, edit, rename, delete, rm -rf, git status", () => {
    for (const line of [
      "echo x > made.txt && echo y >> made.txt && mv made.txt moved.txt && rm moved.txt",
      "mkdir -p dist/nested && echo o > dist/nested/a && rm -rf dist",
      "mkdir d && mv d d2 && rmdir d2",
      "git status --short"
    ]) {
      const out = confined(line);
      expect(out.status, `${line}: ${out.stderr}`).toBe(0);
    }
  });
});

describe.skipIf(!seatbeltHost)("readable secrets on this host (real sandbox-exec + real git/node loader)", () => {
  let base = "";
  let root = "";
  let env: Record<string, string> = {};

  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8" });
  /** Run under the resolved plan for a given policy — exactly the LocalSandbox.run wrapper. */
  const under = (planFor: SandboxShellConfinement, line: string) => {
    const wrapped = applySandboxShellConfinement(planFor, "sh", ["-c", line]);
    return spawnSync(wrapped.command, [...wrapped.args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  };
  const planFor = (extra: { kernelReadableProtectedPaths?: readonly string[] } = {}) =>
    resolveSandboxShellConfinement({ root, mode: "required", protectedPaths: PROTECTED_WITH_CUSTOM, commandDenylist: DENYLIST, ...extra });

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), "omega-readable-secret-"));
    const home = path.join(base, "home");
    root = path.join(base, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(root, { recursive: true });
    env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.test"
    };
    expect(spawnSync("git", ["init", "-q", root], { env }).status).toBe(0);
  }, 60_000);

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("a git-TRACKED secret (custom `creds`): git diff works after touch, and a loader reads it — no owner flag needed", async () => {
    await writeFile(path.join(root, "creds"), "PORT=3000\n");
    expect(git("add", "creds").status).toBe(0);
    expect(git("commit", "-qm", "commit creds of defaults").status).toBe(0);
    const plan = planFor();
    // Touch a racily-clean tracked secret, then git diff: git must re-read the working copy.
    await writeFile(path.join(root, "creds"), "PORT=3000\n");
    const diff = under(plan, "git diff --stat");
    expect(diff.status, diff.stderr).toBe(0);
    expect(under(plan, "git status --short").stdout).toBe("");
    // A real loader (Node's own --env-file) reads the tracked secret.
    const loader = under(plan, "node --env-file=creds -e \"process.stdout.write(process.env.PORT||'MISSING')\"");
    expect(loader.status, loader.stderr).toBe(0);
    expect(loader.stdout).toBe("3000");
    // Writes to the tracked secret are still denied.
    expect(under(plan, "echo HACKED=1 >> creds").status).not.toBe(0);
  });

  it("an UNTRACKED secret: a loader fails by default, and the operator downgrade restores it (writes still denied)", async () => {
    await writeFile(path.join(root, "creds"), "TOKEN=shh\n");
    expect(git("rm", "-q", "--cached", "creds").status).toBe(0); // creds is now untracked
    const loader = "node --env-file=creds -e \"process.stdout.write(process.env.TOKEN||'MISSING')\"";
    const denied = under(planFor(), loader);
    expect(denied.status).not.toBe(0); // EPERM: an untracked secret stays unreadable
    expect(denied.stdout).not.toContain("shh");
    const downgraded = planFor({ kernelReadableProtectedPaths: ["creds"] });
    const ok = under(downgraded, loader);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe("shh");
    // Even downgraded, creds is not writable.
    expect(under(downgraded, "echo MORE=1 >> creds").status).not.toBe(0);
  });
});
