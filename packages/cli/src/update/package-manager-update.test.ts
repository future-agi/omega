// `omega update` and the launch refresh for Homebrew and npm installs. Homebrew runs are a fake `brew` placed at
// `<temp prefix>/bin/brew` (omega runs the prefix's own brew by absolute path, never one from PATH); npm runs go
// through a runStep seam. No test reaches a real brew, a real npm or the network.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { autoUpdateLockPath } from "./auto-update.js";
import {
  BACKGROUND_STEP_TIMEOUT_MS,
  backgroundUpdateRefusal,
  defaultRunStep,
  homebrewKegOf,
  otherBundleProcesses,
  processesOf,
  waitForLauncherExit,
  waitForParentExit,
  otherInstallProcesses,
  othersInGroup,
  othersMayReach,
  runPackageManagerUpdate,
  unclearSessions,
  stepLine,
  type PackageManagerInstall,
  type PackageManagerSeams,
  type PackageManagerStep,
} from "./package-manager-update.js";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import { OMEGA_DATA_VERSION } from "./data-version.js";
import { keepAsReady, npmPackageDir, READY_DIR, readyCopies } from "./ready-copy.js";
import { cachedUpdateNotice, persistUpdateCheckState, readUpdateCheckState } from "./start-notice.js";
import { defaultProbeVersion } from "./staged-install.js";
import { detectInstallMethod, maybeShowUpdateNotice } from "./update-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-pm-update-")));
  roots.push(root);
  return root;
}

function capture(env: NodeJS.ProcessEnv): {
  io: { env: NodeJS.ProcessEnv; stdout: { write(value: string): boolean } };
  text: () => string;
} {
  let out = "";
  return {
    io: {
      env,
      stdout: {
        write: (value: string) => {
          out += value;
          return true;
        },
      },
    },
    text: () => out,
  };
}

const MANIFEST = {
  name: "@future-agi/omega",
  version: "1.0.1",
  type: "module",
  bin: { omega: "./omega-launch.cjs" },
  omegaRelease: {
    schemaVersion: 1,
    published: {
      cli: "@future-agi/omega",
      core: "@future-agi/omega-core",
      sdk: "@future-agi/omega-sdk",
    },
  },
};

/** Homebrew's layout for the formula: `<prefix>/Cellar/omega/<version>/libexec/omega-launch.cjs` beside its receipt. */
function homebrewLayout(root: string, version = "1.0.1", receipt = true): string {
  const keg = path.join(root, "Cellar", "omega", version);
  mkdirSync(path.join(keg, "libexec"), { recursive: true });
  if (receipt) writeFileSync(path.join(keg, "INSTALL_RECEIPT.json"), "{}\n");
  writeFileSync(
    path.join(keg, "libexec", "package.json"),
    JSON.stringify({ ...MANIFEST, version }),
  );
  writeFileSync(path.join(keg, "libexec", "omega-launch.cjs"), "// entry\n");
  return path.join(keg, "libexec", "omega-launch.cjs");
}

/**
 * A fake brew at `<prefix>/bin/brew`: logs each call (argv and the two HOMEBREW_* settings) and, on `upgrade`, links
 * `<prefix>/bin/omega` to report NEW_VERSION. FAIL_ON names a subcommand that exits 7.
 */
function fakeBrew(prefix: string): string {
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  const log = path.join(prefix, "brew.log");
  const brew = path.join(prefix, "bin", "brew");
  writeFileSync(
    brew,
    [
      "#!/bin/sh",
      `printf '%s|%s|%s\\n' "$*" "\${HOMEBREW_NO_AUTO_UPDATE:-}" "\${HOMEBREW_NO_INSTALL_CLEANUP:-}" >> '${log}'`,
      'if [ "$1" = "$FAIL_ON" ]; then echo "Error: simulated" >&2; exit 7; fi',
      'if [ "$1" = "$SLOW_ON" ]; then sleep 1; fi',
      `if [ "$1" = upgrade ]; then printf '#!/bin/sh\\nif [ "$1" = chat ]; then %s fi\\necho %s\\n' "\${CHAT:-:;}" "$NEW_VERSION" > '${prefix}/bin/omega'; chmod +x '${prefix}/bin/omega'; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(brew, 0o755);
  return log;
}

const brewCalls = (log: string): string[] =>
  existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];

describe("install-method detection", () => {
  it("a keg under <prefix>/Cellar/omega/<version>/ with Homebrew's receipt is Homebrew's, at that prefix", () => {
    const root = scratch();
    const entry = homebrewLayout(root);
    expect(detectInstallMethod(entry)).toEqual({
      kind: "homebrew",
      formula: "future-agi/tap/omega",
      version: "1.0.1",
      prefix: root,
    });
    expect(
      homebrewKegOf("/home/dev/.linuxbrew/Cellar/omega/1.4.0_1/libexec/omega.mjs", () => true),
    ).toEqual({ prefix: "/home/dev/.linuxbrew", kegVersion: "1.4.0_1" });
  });

  it("a Cellar path with no Homebrew receipt is not Homebrew's (any directory can be named Cellar)", () => {
    const root = scratch();
    const entry = homebrewLayout(root, "1.0.1", false);
    expect(homebrewKegOf(entry)).toBeUndefined();
    expect(detectInstallMethod(entry).kind).not.toBe("homebrew");
  });

  it("a global npm install under Homebrew's prefix is npm's, even with HOMEBREW_PREFIX set", () => {
    const root = scratch();
    const pkg = path.join(root, "lib", "node_modules", "@future-agi", "omega");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify(MANIFEST));
    writeFileSync(path.join(pkg, "omega-launch.cjs"), "// entry\n");
    vi.stubEnv("HOMEBREW_PREFIX", root);
    try {
      expect(detectInstallMethod(path.join(pkg, "omega-launch.cjs"))).toEqual({
        kind: "npm-registry",
        packageName: "@future-agi/omega",
        version: "1.0.1",
        prefix: root,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a copy in a project's node_modules is npm's with no global prefix", () => {
    const root = scratch();
    const pkg = path.join(root, "app", "node_modules", "@future-agi", "omega");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify(MANIFEST));
    writeFileSync(path.join(pkg, "omega-launch.cjs"), "// entry\n");
    expect(detectInstallMethod(path.join(pkg, "omega-launch.cjs"))).toEqual({
      kind: "npm-registry",
      packageName: "@future-agi/omega",
      version: "1.0.1",
    });
  });
});

describe("omega update on a Homebrew install", () => {
  function brewInstall(): {
    root: string;
    log: string;
    method: PackageManagerInstall;
    env: NodeJS.ProcessEnv;
  } {
    const root = scratch();
    homebrewLayout(root);
    const log = fakeBrew(root);
    return {
      root,
      log,
      method: { kind: "homebrew", formula: "future-agi/tap/omega", version: "1.0.1", prefix: root },
      env: { OMEGA_HOME: path.join(root, "home"), PATH: "/usr/bin:/bin", NEW_VERSION: "1.4.0" },
    };
  }
  const latest: PackageManagerSeams = { fetchLatestVersion: async () => "1.4.0" };

  it("prints each command, runs the prefix's brew update then upgrade (no auto-update, no cleanup), and reports old → new", async () => {
    const { root, log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams: latest }),
      out.text(),
    ).toBe(0);
    expect(brewCalls(log)).toEqual(["update||", "upgrade future-agi/tap/omega|1|1"]);
    expect(out.text()).toContain(`$ ${root}/bin/brew update\n`);
    expect(out.text()).toContain(
      `$ HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 ${root}/bin/brew upgrade future-agi/tap/omega\n`,
    );
    expect(out.text()).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(out.text()).toContain("brew cleanup omega");
    expect(readUpdateCheckState(env)).toMatchObject({
      latestVersion: "1.4.0",
      updateAvailable: false,
      installedBy: "homebrew",
    });
  });

  it("stops after a failed brew update and leaves the install alone", async () => {
    const { log, method, env } = brewInstall();
    const out = capture({ ...env, FAIL_ON: "update" });
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env: { ...env, FAIL_ON: "update" },
        method,
        seams: latest,
      }),
    ).toBe(1);
    expect(brewCalls(log)).toEqual(["update||"]);
    expect(out.text()).toContain(
      "failed (exit 7). omega 1.0.1 is still installed; nothing after it ran.",
    );
  });

  it("does not call an upgrade done when the new version's chat does not load", async () => {
    const { method, env } = brewInstall();
    const out = capture(env);
    const bad = { ...env, CHAT: "echo 'resolveFlag is not a function' >&2; exit 1;" };
    expect(
      await runPackageManagerUpdate({ args: [], io: out.io, env: bad, method, seams: latest }),
    ).toBe(1);
    expect(out.text()).toContain(
      "✗ Homebrew installed omega 1.4.0, but its chat does not start (resolveFlag is not a function).",
    );
    expect(out.text()).toContain("brew reinstall future-agi/tap/omega");
    expect(out.text()).not.toContain("✓");
  });
  it("runs no brew when the disk has no room for the new version", async () => {
    const { root, log, method, env } = brewInstall();
    writeFileSync(path.join(root, "Cellar/omega/1.0.1/libexec/chunk"), "x".repeat(2 ** 20));
    const out = capture(env);
    const seams = { ...latest, freeBytes: () => 0 };
    expect(await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams })).toBe(1);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toMatch(/✗ not updated: it needs about \d+ MB free on the disk that holds /u);
    expect(out.text()).toContain("omega 1.0.1 is still installed; nothing ran.");
  });
  it("runs no brew beside another update that does not end", async () => {
    const { log, method, env } = brewInstall();
    mkdirSync(autoUpdateLockPath(env), { recursive: true });
    writeFileSync(
      path.join(autoUpdateLockPath(env), "owner.json"),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
    );
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: { ...latest, lockWaitMs: 0 },
      }),
    ).toBe(1);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toContain("nothing ran. Run `omega update` again when it finishes.");
    expect(existsSync(autoUpdateLockPath(env))).toBe(true); // the other update's lock is left alone
  });

  it("holds the update lock while brew runs, and releases it after", async () => {
    const { method, env } = brewInstall();
    const held: boolean[] = [];
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: {
          ...latest,
          runStep: (step, output, stepEnv, timeoutMs) => {
            held.push(existsSync(autoUpdateLockPath(env)));
            return defaultRunStep(step, output, stepEnv, timeoutMs);
          },
        },
      }),
      out.text(),
    ).toBe(0);
    expect(held).toEqual([true, true]);
    expect(existsSync(autoUpdateLockPath(env))).toBe(false);
  });

  it("puts no time limit on brew in the foreground; only the background run has one", async () => {
    const { method, env } = brewInstall();
    const limits: Array<number | undefined> = [];
    const out = capture(env);
    await runPackageManagerUpdate({
      args: [],
      io: out.io,
      env,
      method,
      seams: {
        ...latest,
        runStep: (step, output, stepEnv, timeoutMs) => {
          limits.push(timeoutMs);
          return defaultRunStep(step, output, stepEnv, timeoutMs);
        },
      },
    });
    expect(limits).toEqual([undefined, undefined]);
    // The real runner honours the limit it is given, and runs to the end without one.
    const upgrade: PackageManagerStep = {
      tool: "brew",
      brew: path.join(method.prefix!, "bin", "brew"),
      args: ["update"],
      env: {},
    };
    const slow = { ...env, SLOW_ON: "update" };
    const fd = openSync(path.join(method.prefix!, "step.log"), "w");
    try {
      expect(defaultRunStep(upgrade, { fd }, slow, 100).status).toBeNull();
      expect(defaultRunStep(upgrade, { fd }, slow, undefined).status).toBe(0);
    } finally {
      closeSync(fd);
    }
  });

  it("runs nothing when the tap already has this version", async () => {
    const { log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: { fetchLatestVersion: async () => "1.0.1" },
      }),
    ).toBe(0);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toContain("already up to date (omega 1.0.1)");
  });

  it("never runs sudo: a Cellar the user cannot write gets the commands to run by hand", async () => {
    const { log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: { ...latest, writable: () => false },
      }),
    ).toBe(1);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toContain("omega never runs sudo");
    expect(out.text()).toContain("brew upgrade future-agi/tap/omega");
  });

  it("the launch refresh only records the new version: the notice names the brew command, and brew never runs", async () => {
    const { log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: out.io,
        env,
        method,
        seams: latest,
      }),
    ).toBe(0);
    expect(out.text()).toBe("");
    expect(brewCalls(log)).toEqual([]);
    const state = readUpdateCheckState(env);
    expect(state).toMatchObject({
      latestVersion: "1.4.0",
      updateAvailable: true,
      installedBy: "homebrew",
    });
    expect(cachedUpdateNotice(state)).toBe(
      "↑ omega 1.4.0 is available — run `omega update` (it runs `brew upgrade future-agi/tap/omega`)",
    );
  });
});

describe("the launch refresh on a global npm install", () => {
  function npmInstall(): {
    root: string;
    prefix: string;
    method: PackageManagerInstall;
    env: NodeJS.ProcessEnv;
  } {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    writeNpmInstall(prefix, "1.0.1");
    return {
      root,
      prefix,
      method: { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1", prefix },
      env: { OMEGA_HOME: path.join(root, "home") },
    };
  }
  function seams(
    steps: PackageManagerStep[],
    overrides: Partial<PackageManagerSeams> = {},
  ): PackageManagerSeams {
    return {
      fetchLatestVersion: async () => "1.4.0",
      publishedSize: async () => undefined,
      runStep: (step, output) => {
        steps.push(step);
        if (step.tool === "npm") writeNpmInstall(step.prefix, "1.4.0");
        if (typeof output === "object") writeFileSync(output.fd, "added 1 package\n");
        return { status: 0 };
      },
      waitForLauncherExit: async () => true,
      otherInstallProcesses: () => [],
      waitForOthers: async () => undefined,
      isServed: async () => true, isTakenBack: async () => false,
      platform: "linux",
      ...overrides,
    };
  }

  it("puts the new version beside the running one under the lock, logs npm's output and announces it once", async () => {
    const { prefix, method, env } = npmInstall();
    const live = npmPackageDir(prefix, "@future-agi/omega");
    const files = (): readonly string[] =>
      readdirSync(live).filter((name) => name !== READY_DIR).map((name) => `${name} ${statSync(path.join(live, name)).ino}`);
    const before = files();
    const steps: PackageManagerStep[] = [];
    const s = seams(steps, {
      otherInstallProcesses: () => [4242], // open windows do not hold it up
      runStep: (step, output) => {
        expect(existsSync(autoUpdateLockPath(env))).toBe(true);
        steps.push(step);
        if (step.tool === "npm") writeNpmInstall(step.prefix, "1.4.0");
        if (typeof output === "object") writeFileSync(output.fd, "added 1 package\n");
        return { status: 0 };
      },
    });
    expect(
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: capture(env).io,
        env,
        method,
        seams: s,
      }),
    ).toBe(0);
    const scope = path.join(prefix, "lib", "node_modules", "@future-agi");
    expect(steps).toEqual([
      {
        tool: "npm",
        prefix: expect.stringMatching(/\/\.omega-update-\d+-\w{6}$/u),
        packageName: "@future-agi/omega",
        version: "1.4.0", // the one that was checked, not whatever is newest when npm runs
      },
    ]);
    expect(steps.map((step) => step.tool === "npm" && path.dirname(step.prefix))).toEqual([scope]);
    // No file of the running copy changed; the command runs the new one.
    expect(files()).toEqual(before);
    expect(defaultProbeVersion(path.join(live, "omega-launch.cjs"), process.env)).toBe("1.0.1");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.4.0");
    expect(readdirSync(scope)).toEqual(["omega"]);
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toBe(
      "added 1 package\n",
    );
    expect(existsSync(autoUpdateLockPath(env))).toBe(false);
    expect(
      JSON.parse(
        readFileSync(path.join(env["OMEGA_HOME"]!, "registry-install-history.json"), "utf8"),
      ).entries,
    ).toEqual([
      expect.objectContaining({ packageName: "@future-agi/omega", version: "1.0.1", prefix }),
    ]);

    // The next launch shows what changed, once.
    const first = capture(env);
    maybeShowUpdateNotice(first.io, tmpdir(), env, {
      spawn: () => ({ unref: () => undefined }),
      detectMethod: () => method,
      interactive: false,
    });
    expect(first.text()).toBe(
      "✓ omega updated itself 1.0.1 → 1.4.0 with npm; changes: https://github.com/future-agi/omega/releases/tag/v1.4.0 (`omega update rollback --yes` goes back)\n",
    );
    const second = capture(env);
    maybeShowUpdateNotice(second.io, tmpdir(), env, {
      spawn: () => ({ unref: () => undefined }),
      detectMethod: () => method,
      interactive: false,
    });
    expect(second.text()).toBe("");
  });

  it("gives up when the process that started it never exits", async () => {
    vi.useFakeTimers();
    try {
      let ended: boolean | undefined;
      void waitForLauncherExit().then((value) => (ended = value));
      await vi.advanceTimersByTimeAsync(11 * 60 * 60 * 1000);
      expect(ended).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
      expect(ended).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives npm the background time limit", async () => {
    const { method, env } = npmInstall();
    const limits: Array<number | undefined> = [];
    const steps: PackageManagerStep[] = [];
    await runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: capture(env).io,
      env,
      method,
      seams: seams(steps, {
        runStep: (_step, _output, _env, timeoutMs) => {
          limits.push(timeoutMs);
          return { status: 0 };
        },
      }),
    });
    expect(limits).toEqual([BACKGROUND_STEP_TIMEOUT_MS]);
  });

  it("by hand puts the new version beside the open windows, and where it cannot, replaces it and names them", async () => {
    const beside = "  Open Omega windows keep working on the version they have. Type /restart in each one to move it.\n";
    for (const [others, writable, line] of [
      [[4242], true, beside],
      [undefined, true, beside],
      [[4242], false, "  ! another omega process runs from this install. Restart it afterwards.\n"],
      [undefined, false, "  ! omega cannot tell whether another omega runs from this install. If it does, restart it afterwards.\n"],
    ] as const) {
      const { prefix, method, env } = npmInstall();
      const out = capture(env);
      const seam = seams([], {
        otherInstallProcesses: () => others,
        writable: (dir) => writable || path.basename(dir) !== "bin",
      });
      expect(await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams: seam })).toBe(0);
      expect(out.text()).toContain(line);
      expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.4.0");
      expect(existsSync(path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-ready"))).toBe(writable);
    }
  });

  it("when npm leaves out a package: the background run names it and the way on, `omega update` goes on, then it updates again", async () => {
    const { prefix, method, env } = npmInstall();
    writeNpmInstall(prefix, "1.0.1", { optional: ["playwright"] });
    const release = (version: string): PackageManagerSeams =>
      seams([], {
        fetchLatestVersion: async () => version,
        otherInstallProcesses: () => [],
        runStep: (step) => {
          if (step.tool === "npm")
            writeNpmInstall(step.prefix, version, { optional: ["playwright"], installs: [] });
          return { status: 0 };
        },
      });
    const update = async (args: string[], from: string, to: string): Promise<string> => {
      const out = capture(env);
      const code = await runPackageManagerUpdate({
        args,
        io: out.io,
        env,
        method: { ...method, version: from },
        seams: release(to),
      });
      expect(code, out.text()).toBe(0);
      return out.text();
    };
    const background = ["--check", "--background"];
    const notice =
      "↑ omega 1.4.0 is available, but npm left out playwright — run `omega update` to update without it (the browser tools do not work then)";
    await update(background, "1.0.1", "1.4.0");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.0.1");
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
      / omega 1\.0\.1 was not updated to 1\.4\.0: npm left out playwright, which the installed copy has\. Run `omega update` to update without it: the browser tools do not work then\. omega 1\.0\.1 is still installed\.\n$/u,
    );
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(notice);
    await update(["--check"], "1.0.1", "1.4.0"); // a check that installs nothing does not forget it
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(notice);
    await update(["--check"], "1.0.1", "1.4.1"); // nothing is known about a newer version
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(
      "↑ omega 1.4.1 is available — run `omega update`",
    );
    const text = await update([], "1.0.1", "1.4.0");
    expect(text).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(text).toContain(
      `! npm left out playwright, so the browser tools do not work. When npm can install it again, this puts it back:\n    npm i -g --prefix ${prefix} @future-agi/omega@latest\n`,
    );
    expect(readUpdateCheckState(env)?.missingPackage).toBeUndefined();
    persistUpdateCheckState({ ...readUpdateCheckState(env), lastCheck: 0 }, env); // the next day
    await update(background, "1.4.0", "1.5.0");
    expect(readUpdateCheckState(env)).toMatchObject({ autoUpdatedTo: "1.5.0" });
  });

  it("updates a package folder this account may not write, and names the command that deletes the old one", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may write it
    const readOnly = async (args: string[]): Promise<{ text: string; log: string; rm: string }> => {
      const { prefix, method, env } = npmInstall();
      const live = path.join(prefix, "lib/node_modules/@future-agi/omega");
      chmodSync(live, 0o555);
      const out = capture(env);
      const code = await runPackageManagerUpdate({ args, io: out.io, env, method, seams: seams([]) });
      expect(code, out.text()).toBe(0);
      expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.4.0");
      const [left] = readdirSync(path.dirname(live)).filter((name) => name !== "omega");
      chmodSync(path.join(path.dirname(live), left!), 0o755);
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      return {
        text: out.text(),
        log: existsSync(log) ? readFileSync(log, "utf8") : "",
        rm: `this deletes it:\n    sudo rm -rf ${path.join(path.dirname(live), left!)}\n`,
      };
    };
    const byHand = await readOnly([]);
    expect(byHand.text).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(byHand.text).toContain(byHand.rm);
  });

  it("waits for the last window when it may not write the package folder, then takes npm's place", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may write it
    const { prefix, method, env } = npmInstall();
    const scope = path.join(prefix, "lib/node_modules/@future-agi");
    chmodSync(path.join(scope, "omega"), 0o555); // a new version beside the open windows would go in here
    const steps: PackageManagerStep[] = [];
    const look = (isClosed: boolean): Promise<number> =>
      runPackageManagerUpdate({ args: ["--check", "--background"], io: capture(env).io, env, method, seams: seams(steps, { waitForLauncherExit: async () => isClosed }) });
    await look(false);
    expect(steps).toEqual([]);
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toContain("the omega session that started this update is still open");
    expect(readUpdateCheckState(env)?.updateAvailable).toBe(true); // the notice stays
    await look(true);
    for (const left of readdirSync(scope)) chmodSync(path.join(scope, left), 0o755);
    expect(steps).toHaveLength(1);
    expect(readyCopies(prefix, "@future-agi/omega")).toEqual([]);
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.4.0");
  });

  it("reports no success, and names the installed version, when another one was installed while it ran", async () => {
    const attempt = async (args: string[]): Promise<{ code: number; text: string; log: string }> => {
      const { prefix, method, env } = npmInstall();
      const out = capture(env);
      const code = await runPackageManagerUpdate({
        args,
        io: out.io,
        env,
        method,
        seams: seams([], { publishedSize: async () => void writeNpmInstall(prefix, "1.5.0") }),
      });
      expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.5.0");
      expect(readUpdateCheckState(env)?.autoUpdatedTo).toBeUndefined();
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      return { code, text: out.text(), log: existsSync(log) ? readFileSync(log, "utf8") : "" };
    };
    const byHand = await attempt([]);
    expect(byHand.code).toBe(1);
    expect(byHand.text).toContain(
      "✗ not updated: omega 1.5.0 was installed while this ran.\n    omega 1.5.0 is installed now.\n",
    );
    expect(byHand.text).not.toContain("✓");
    const background = await attempt(["--check", "--background"]);
    expect([background.code, background.text]).toEqual([0, ""]);
    expect(background.log).toMatch(
      / omega 1\.0\.1 was not updated to 1\.4\.0: omega 1\.5\.0 was installed while this ran\. omega 1\.5\.0 is installed now\.\n$/u,
    );
  });

  it("does not say that the old version is still installed while another npm is replacing it", async () => {
    for (const args of [[], ["--check", "--background"]]) {
      const { prefix, method, env } = npmInstall();
      const manifest = path.join(prefix, "lib/node_modules/@future-agi/omega/package.json");
      const out = capture(env);
      await runPackageManagerUpdate({
        args,
        io: out.io,
        env,
        method,
        seams: seams([], { publishedSize: async () => void rmSync(manifest) }),
      });
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      const said = args.length === 0 ? out.text() : readFileSync(log, "utf8");
      expect(said).toMatch(
        /\/omega was changed while this ran\.\s+no complete omega is installed at this moment, as while an npm runs; check with `omega --version`\.\n$/u,
      );
      expect(said).not.toContain("still installed");
    }
  });

  it.each([
    ["has installed it", 0],
    ["gave up", 1],
  ])("omega update waits for the background one, which %s", async (end, npmRuns) => {
    const { prefix, method, env } = npmInstall();
    const lock = autoUpdateLockPath(env);
    mkdirSync(lock, { recursive: true });
    writeFileSync(
      path.join(lock, "owner.json"),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
    );
    const steps: PackageManagerStep[] = [];
    let text = "";
    const write = (part: string): boolean => {
      text += part;
      if (!part.includes("waiting until it has finished")) return true;
      if (end === "has installed it") writeNpmInstall(prefix, "1.4.0");
      rmSync(lock, { recursive: true });
      return true;
    };
    const io = { env, stdout: { write } };
    const code = await runPackageManagerUpdate({ args: [], io, env, method, seams: seams(steps) });
    expect(code).toBe(0);
    expect(steps).toHaveLength(npmRuns);
    expect(text).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.4.0");
  });

  it("does not download again a version that did not start here, and says which one", async () => {
    const { method, env } = npmInstall();
    const steps: PackageManagerStep[] = [];
    const s = seams(steps, {
      runStep: (step) => {
        steps.push(step);
        if (step.tool === "npm") writeNpmInstall(step.prefix, "1.4.0", { chat: "echo broken >&2; exit 1" });
        return { status: 0 };
      },
      // Blamed on the version only when every byte of it arrived.
      publishedSize: async () => {
        const step = steps.at(-1)!;
        const dir = step.tool === "npm" ? npmPackageDir(step.prefix, "@future-agi/omega") : "";
        const files = readdirSync(dir).map((name) => statSync(path.join(dir, name)).size);
        return { files: files.length, bytes: files.reduce((sum, size) => sum + size, 0) };
      },
    });
    const nextDay = (): void => {
      const file = path.join(env["OMEGA_HOME"]!, "update-check.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), lastCheck: 0 }));
    };
    const check = (): Promise<number> =>
      runPackageManagerUpdate({ args: ["--check", "--background"], io: capture(env).io, env, method, seams: s });
    await check();
    expect(readUpdateCheckState(env)?.notReady).toEqual({ version: "1.4.0", why: "start" });
    nextDay();
    await check();
    expect(steps.length).toBe(1);
    expect(readUpdateCheckState(env)?.notReady).toEqual({ version: "1.4.0", why: "start" });
  });

  it("leaves a version that stores data in a new way to the user while windows may be open", async () => {
    const { prefix, method, env } = npmInstall();
    const newer = (step: PackageManagerStep): { status: number } => {
      if (step.tool !== "npm") return { status: 0 };
      writeNpmInstall(step.prefix, "1.4.0");
      const manifest = path.join(npmPackageDir(step.prefix, "@future-agi/omega"), "package.json");
      writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), omegaDataVersion: OMEGA_DATA_VERSION + 1 }));
      return { status: 0 };
    };
    const look = (isClosed: boolean): Promise<number> =>
      runPackageManagerUpdate({ args: ["--check", "--background"], io: capture(env).io, env, method, seams: seams([], { runStep: newer, waitForLauncherExit: async () => isClosed }) });
    await look(false);
    expect(readUpdateCheckState(env)?.notReady).toEqual({ version: "1.4.0", why: "data" });
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.0.1");
    // Asked for by hand: refused while a window is open, done when none is.
    const update = async (others: readonly number[]): Promise<string> => {
      const out = capture(env);
      await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams: seams([], { runStep: newer, otherInstallProcesses: () => others }) });
      return out.text();
    };
    expect(await update([4242])).toContain("Close all Omega windows and run it again");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.0.1");
    expect(await update([])).toContain("✓ updated omega 1.0.1 → 1.4.0.");
  });

  it("installs a version that stores data in a new way by itself, once the last window is closed", async () => {
    const { prefix, method, env } = npmInstall();
    const steps: PackageManagerStep[] = [];
    const order: string[] = [];
    const s = seams(steps, {
      runStep: (step) => {
        order.push("npm");
        if (step.tool !== "npm") return { status: 0 };
        writeNpmInstall(step.prefix, "1.4.0");
        const manifest = path.join(npmPackageDir(step.prefix, "@future-agi/omega"), "package.json");
        writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), omegaDataVersion: OMEGA_DATA_VERSION + 1 }));
        return { status: 0 };
      },
      waitForLauncherExit: async () => (order.push("wait"), true),
    });
    const look = (): Promise<number> =>
      runPackageManagerUpdate({ args: ["--check", "--background"], io: capture(env).io, env, method, seams: s });
    await look();
    expect(order).toEqual(["npm", "wait", "npm"]);
    expect(readyCopies(prefix, "@future-agi/omega")).toEqual([]); // in npm's own place
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.4.0");
    expect(readUpdateCheckState(env)).toMatchObject({ autoUpdatedTo: "1.4.0", updateAvailable: false });
    expect(readUpdateCheckState(env)?.notReady).toBeUndefined();
  });

  it("puts a copy in use that a stopped update had already kept, at the next check and without npm", async () => {
    const { prefix, method, env } = npmInstall();
    const ran: PackageManagerStep[] = [];
    const next = async (version: string): Promise<void> => {
      const file = path.join(env["OMEGA_HOME"]!, "update-check.json");
      if (existsSync(file)) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), lastCheck: 0 }));
      await runPackageManagerUpdate({
        args: ["--check", "--background"], io: capture(env).io, env, method,
        seams: seams([], {
          fetchLatestVersion: async () => version,
          runStep: (step) => { ran.push(step); if (step.tool === "npm") writeNpmInstall(step.prefix, version); return { status: 0 }; },
        }),
      });
    };
    await next("1.4.0");
    const staging = path.join(path.dirname(npmPackageDir(prefix, "@future-agi/omega")), ".omega-update-1-abcdef");
    writeNpmInstall(staging, "1.5.0");
    writeFileSync(path.join(staging, "owner"), "omega update staging directory");
    keepAsReady(staging, prefix, "@future-agi/omega", "1.5.0"); // stopped here, before the command moved
    ran.length = 0;
    await next("1.5.0");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.5.0");
    expect(ran).toEqual([]);
  });

  it("keeps the version before, and an older one while a window uses it, also one that may leave no marker", async () => {
    const { prefix, method, env } = npmInstall();
    const next = async (version: string): Promise<void> => {
      await runPackageManagerUpdate({
        args: ["--check", "--background"], io: capture(env).io, env, method,
        seams: seams([], {
          fetchLatestVersion: async () => version,
          platform: process.platform,
          runStep: (step) => { if (step.tool === "npm") writeNpmInstall(step.prefix, version); return { status: 0 }; },
        }),
      });
    };
    const versions = (): readonly string[] => readyCopies(prefix, "@future-agi/omega").map((copy) => copy.version).sort();
    const leftLongAgo = (version: string): string => {
      const old = readyCopies(prefix, "@future-agi/omega").find((copy) => copy.version === version)!;
      const anHourAgo = new Date(Date.now() - 3_600_000);
      utimesSync(path.join(old.root, "retired"), anHourAgo, anHourAgo);
      return old.packageDir;
    };
    for (const version of ["1.4.0", "1.5.0", "1.6.0", "1.7.0"]) await next(version);
    expect(versions()).toEqual(["1.4.0", "1.5.0", "1.6.0", "1.7.0"]); // the first two were left a moment ago
    await next("1.8.0");
    expect(versions()).toEqual(["1.4.0", "1.5.0", "1.6.0", "1.7.0"]);
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toContain("open Omega windows still use two older versions");
    const old = leftLongAgo("1.4.0");
    leftLongAgo("1.5.0");
    // A window that runs from it keeps it …
    const markers = path.join(old, ".omega-sessions");
    mkdirSync(markers);
    writeFileSync(path.join(markers, String(process.ppid)), "");
    await next("1.8.0");
    expect(versions()).toEqual(["1.4.0", "1.6.0", "1.7.0", "1.8.0"]);
    // … so does one that names it in its title, because it may leave no marker there …
    rmSync(markers, { recursive: true });
    const titled = spawn(process.execPath, [`--title=omega ${old}`, "-e", "console.log(1); setTimeout(() => {}, 60000)"]);
    await once(titled.stdout, "data");
    await next("1.9.0");
    expect(versions()).toEqual(["1.4.0", "1.6.0", "1.7.0", "1.8.0"]);
    expect(otherInstallProcesses(method)).toEqual([titled.pid]); // and it counts as a window of this install
    // … and the next update removes it when they are gone.
    titled.kill();
    await once(titled, "exit");
    await next("1.9.0");
    expect(versions()).toEqual(["1.6.0", "1.7.0", "1.8.0", "1.9.0"]);
    // The one before stays, however long ago it was left: the way back needs no network.
    for (const version of ["1.6.0", "1.7.0", "1.8.0"]) leftLongAgo(version);
    await next("1.9.0");
    expect(versions()).toEqual(["1.8.0", "1.9.0"]);
  });

  it("finds another process running this install by its command line, and never itself", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const { prefix, method } = npmInstall();
    const bin = path.join(prefix, "bin", "omega");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", bin, "chat"], {
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(otherInstallProcesses(method)).toEqual([other.pid]);
      expect(otherInstallProcesses(method, process.platform, other.pid!)).toEqual([]);
      expect(otherInstallProcesses({ ...method, prefix: path.join(prefix, "elsewhere") })).toEqual(
        [],
      );
    } finally {
      other.kill();
    }
  });

  it("finds a session by the marker its launcher left in the package, when its command line shows no path", () => {
    const { prefix, method } = npmInstall();
    const markers = path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-sessions");
    mkdirSync(markers);
    for (const pid of [process.pid, process.ppid, 2 ** 22 + 1])
      writeFileSync(path.join(markers, String(pid)), "");
    expect(otherInstallProcesses(method)).toEqual([process.ppid]); // not itself, and not a process that is gone
  });
  it("stops after two older copies when it cannot tell who uses them, says so at one launch, and by hand goes on", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root reads the markers
    const { prefix, method, env } = npmInstall();
    const next = async (args: string[], version: string): Promise<string> => {
      const out = capture(env);
      const before = readUpdateCheckState(env);
      if (before !== undefined) persistUpdateCheckState({ ...before, lastCheck: 0 }, env);
      const code = await runPackageManagerUpdate({
        args, io: out.io, env, method,
        seams: seams([], {
          fetchLatestVersion: async () => version,
          platform: process.platform,
          runStep: (step) => { if (step.tool === "npm") writeNpmInstall(step.prefix, version); return { status: 0 }; },
        }),
      });
      expect(code, out.text()).toBe(0);
      return out.text();
    };
    const launch = (): string => {
      const out = capture(env);
      maybeShowUpdateNotice(out.io, prefix, env, {
        spawn: () => ({ unref: () => {} }),
        running: "1.0.1",
      });
      return out.text();
    };
    const background = ["--check", "--background"];
    const plain = "↑ omega 1.8.0 is available — run `omega update`";
    const why = " (it did not update itself: it cannot tell whether another omega is open, see auto-update.log)\n";
    for (const version of ["1.4.0", "1.5.0", "1.6.0", "1.7.0"]) await next(background, version);
    // Another account's older launcher made these folders for itself alone.
    for (const copy of readyCopies(prefix, "@future-agi/omega")) mkdirSync(path.join(copy.packageDir, ".omega-sessions"), { mode: 0 });
    const omega = spawn(process.execPath, ["--title=omega", "-e", "console.log(1); setTimeout(() => {}, 60000)"]);
    try {
      await once(omega.stdout, "data");
      await next(background, "1.8.0");
      expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toContain("omega 1.7.0 was not updated to 1.8.0: the permissions of ");
      expect([launch(), launch()]).toEqual([`${plain}${why}`, `${plain}\n`]);
      await next(background, "1.8.0"); // the next day, the same version
      expect(launch()).toBe(`${plain}\n`);
      expect(await next([], "1.8.0")).toContain("✓ updated omega 1.7.0 → 1.8.0.");
      expect(readUpdateCheckState(env)?.sessionsUnclear).toBeUndefined();
    } finally {
      omega.kill();
    }
  });

  it("reads the lines of ps, also those of a title with the blanks that macOS leaves behind it", () => {
    expect(processesOf("    1 /sbin/launchd\n  733 omega /opt/o/lib/node_modules/@future-agi/omega        \n  734 omega-launcher   \n  801 omega /opt/o/lib/node_mod\n55457 npm exec @playwright/mcp@latest  \n\n")).toEqual([
      [1, "/sbin/launchd"], [733, "omega /opt/o/lib/node_modules/@future-agi/omega"], [734, "omega-launcher"],
      [801, "omega /opt/o/lib/node_mod"], [55457, "npm exec @playwright/mcp@latest"],
    ]);
  });

  it("finds an omega that may leave no session marker by the folder its title names, and no omega of another install", () => {
    const { root, prefix, method } = npmInstall();
    const live = path.join(prefix, "lib/node_modules/@future-agi/omega");
    const found = (title: string, install = method): readonly number[] | undefined => {
      const table = [[1, "init"], [process.ppid, title]] as const;
      const bundle = otherBundleProcesses(
        path.join(install.prefix!, "lib/node_modules/@future-agi/omega"),
        "linux",
        process.pid,
        table,
      );
      expect(bundle).toEqual(otherInstallProcesses(install, "linux", process.pid, table));
      return bundle;
    };
    expect(found(`omega ${live}`)).toEqual([process.ppid]);
    expect(found(`omega ${live.slice(0, -9)}`)).toEqual([process.ppid]); // cut to the length of its command line
    symlinkSync(prefix, path.join(root, "link"));
    expect(found(`omega ${live}`, { ...method, prefix: path.join(root, "link") })).toEqual([
      process.ppid,
    ]);
    chmodSync(live, 0o555); // whoever may write here or not: these run from another install
    for (const title of ["omega", "omega-launcher", `omega ${root}/other/omega`, `omega ${live}2`, "omega chat"])
      expect(found(title), title).toEqual([]);
    chmodSync(live, 0o755);
    expect(found(`omega ${live}`, { ...method, prefix: path.join(root, "gone") })).toEqual([]);

    // The cut may fall inside a letter that takes several bytes, wherever that is.
    const foreign = path.join(root, "\u65e5\u672c\u8a9e \u{1f600}");
    mkdirSync(path.join(foreign, "lib/node_modules/@future-agi/omega"), { recursive: true });
    const title = Buffer.from(`omega ${foreign}`);
    for (let length = Buffer.byteLength(`omega ${root}/`); length <= title.length; length += 1)
      expect(found(title.toString("utf8", 0, length), { ...method, prefix: foreign }), String(length)).toEqual([process.ppid]);
  });

  it("cannot tell while an omega runs and the session markers cannot be read", (test) => {
    if (process.getuid?.() === 0) test.skip(); // root reads them
    const { prefix, method } = npmInstall();
    const markers = path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-sessions");
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
    const pid = sleeper.pid!;
    const others = (title: string, of = pid): readonly number[] | undefined =>
      otherInstallProcesses(method, "linux", process.pid, [[1, "init"], [of, title]]);
    try {
      mkdirSync(markers);
      // Nobody can read or write it, or the other Omega can write but this process cannot see it.
      for (const mode of [0, 0o300]) {
        chmodSync(markers, mode);
        expect([others("omega"), others("omega-launcher"), others("node")]).toEqual([undefined, undefined, []]);
        expect(unclearSessions(path.dirname(markers), "linux", process.pid, [[1, "init"], [pid, "omega"]])).toBe(
          `the permissions of ${markers} hide whether process ${pid}, another omega, runs from this install`,
        );
        // The launcher that waits for this very process is no other session.
        expect([others("omega-launcher", process.ppid), others("omega", process.ppid)]).toEqual([[], undefined]);
      }
      chmodSync(markers, 0o755);
      expect(others("omega")).toEqual([]);
      writeFileSync(path.join(markers, String(pid)), "");
      expect(others("omega")).toEqual([pid]);
    } finally {
      sleeper.kill();
    }
  });

  it("cannot tell when the system hides other accounts' processes, but only in a package they can reach", (test) => {
    if (!othersMayReach(tmpdir())) test.skip(); // a private temporary folder
    const { root, prefix, method } = npmInstall();
    const live = path.join(prefix, "lib/node_modules/@future-agi/omega");
    const mine = [[process.pid, "omega"]] as const; // process 1 is missing
    const others = (): readonly number[] | undefined => otherInstallProcesses(method, "linux", process.pid, mine);
    chmodSync(root, 0o700);
    expect(others()).toEqual([]);
    chmodSync(root, 0o755);
    expect(others()).toBeUndefined();
    expect(unclearSessions(live, "linux", process.pid, mine)).toBe(
      "this system hides the processes of other accounts, so omega cannot tell whether another omega runs from this install",
    );
    expect(otherInstallProcesses(method, "linux", process.pid, [[1, ""], ...mine])).toEqual([]);

    // A home folder with mode 750 is closed to others unless somebody else is in its group.
    chmodSync(root, 0o750);
    const etc = scratch();
    const { gid } = statSync(root);
    const uid = process.getuid!();
    const inGroup = (passwd: string[], group: string[], of = gid): boolean => {
      writeFileSync(path.join(etc, "passwd"), `${passwd.join("\n")}\n`);
      writeFileSync(path.join(etc, "group"), `${group.join("\n")}\n`);
      return othersInGroup(of, etc);
    };
    const me = `me:x:${uid}:${gid}::/:`;
    const mineOnly = `me:x:${gid}:me,root`;
    expect(inGroup([me], [`me:x:${gid}:me,ann`])).toBe(true);
    expect(othersMayReach(live, etc)).toBe(true);
    expect(inGroup([me, `ann:x:${uid + 1}:${gid}::/:`], [mineOnly])).toBe(true);
    expect(inGroup([me, `ann:x:${uid + 1}:${gid + 1}::/:`], [mineOnly, `ann:x:${gid + 1}:`])).toBe(false);
    expect(othersMayReach(live, etc)).toBe(false);
    // A directory service keeps the account or the group: only a group with the account's own number is private.
    for (const [passwd, group] of [[[me], ["another:x:1:"]], [[], [mineOnly]]] as const)
      expect([uid, uid + 1].map((of) => inGroup([...passwd], [...group], of))).toEqual([false, true]);
    expect(othersMayReach(path.join(root, "gone"))).toBe(true);

    // A folder on the way that belongs to another account is open to that account.
    chmodSync(root, 0o700);
    const getuid = process.getuid!;
    process.getuid = () => uid + 1;
    try {
      expect(othersMayReach(live, etc)).toBe(uid !== 0);
    } finally {
      process.getuid = getuid;
    }
  });

  it("updates when another account keeps its session markers to itself and no omega runs", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root reads them
    const { prefix, method, env } = npmInstall();
    const markers = path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-sessions");
    mkdirSync(markers, { mode: 0 });
    const noOmega = (install: PackageManagerInstall): readonly number[] | undefined =>
      otherInstallProcesses(install, process.platform, process.pid, [[process.pid, "omega"]]);
    expect(noOmega(method)).toEqual([]);
    const steps: PackageManagerStep[] = [];
    await runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: capture(env).io,
      env,
      method,
      seams: seams(steps, { otherInstallProcesses: noOmega }),
    });
    expect(readUpdateCheckState(env)).toMatchObject({ autoUpdatedTo: "1.4.0" });
  });

  it("finds another process running the standalone bundle by its launcher or entry path", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const { root } = npmInstall();
    const installDir = path.join(root, "bundle");
    const launcher = path.join(installDir, "omega-launch.cjs");
    mkdirSync(installDir, { recursive: true });
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", launcher, "chat"], {
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      mkdirSync(path.join(installDir, ".omega-sessions"), { recursive: true });
      writeFileSync(path.join(installDir, ".omega-sessions", String(other.pid)), "");
      expect(otherBundleProcesses(installDir)).toEqual([other.pid]);
      expect(otherBundleProcesses(installDir, "win32")).toEqual([other.pid]);
      expect(otherBundleProcesses(installDir, process.platform, other.pid!)).toEqual([]);
    } finally {
      other.kill();
    }
  });

  it("behind a proxy, waits for the process that started its own launcher, and does not count that launcher", async () => {
    const installDir = path.join(npmInstall().root, "bundle");
    const markers = path.join(installDir, ".omega-sessions");
    mkdirSync(markers, { recursive: true });
    const starter = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: "ignore",
    });
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: "ignore",
    });
    try {
      // The launcher waiting above this process, and another session's launcher waiting above its own Omega.
      writeFileSync(path.join(markers, String(process.ppid)), String(starter.pid));
      writeFileSync(path.join(markers, String(other.pid)), String(starter.pid));
      expect(otherBundleProcesses(installDir)).toEqual([other.pid]);

      const soon = (): Promise<string> =>
        Promise.race([
          waitForParentExit(installDir).then(() => "done"),
          new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 300)),
        ]);
      expect(await soon()).toBe("waiting");
      const gone = new Promise((resolve) => starter.once("exit", resolve));
      starter.kill();
      await gone;
      expect(await soon()).toBe("done");

      // An empty marker is a running Omega, such as the chat that started this update: it is waited for and counted.
      writeFileSync(path.join(markers, String(process.ppid)), "");
      expect(await soon()).toBe("waiting");
      expect(otherBundleProcesses(installDir)).toContain(process.ppid);
    } finally {
      starter.kill();
      other.kill();
    }
  });

  it("decides again under the lock: no npm run when the user updated, rolled back or opted out meanwhile", async () => {
    for (const variant of ["updated-by-hand", "rolled-back", "opted-out"] as const) {
      const { prefix, method, env } = npmInstall();
      const steps: PackageManagerStep[] = [];
      let asked = 0;
      const s = seams(steps, {
        fetchLatestVersion: async () => {
          asked += 1;
          if (asked < 2) return "1.4.0"; // the look; then the lock is taken
          if (variant === "updated-by-hand")
            writeFileSync(
              path.join(prefix, "lib", "node_modules", "@future-agi", "omega", "package.json"),
              JSON.stringify({ name: "@future-agi/omega", version: "1.4.0" }),
            );
          if (variant === "rolled-back")
            writeFileSync(
              path.join(env["OMEGA_HOME"]!, "update-check.json"),
              JSON.stringify({
                lastCheck: Date.now(),
                skippedVersion: "1.4.0",
                installedBy: "npm",
              }),
            );
          if (variant === "opted-out")
            writeFileSync(
              path.join(env["OMEGA_HOME"]!, "config.json"),
              JSON.stringify({ autoUpdate: false }),
            );
          return "1.4.0";
        },
      });
      expect(
        await runPackageManagerUpdate({
          args: ["--check", "--background"],
          io: capture(env).io,
          env,
          method,
          seams: s,
        }),
      ).toBe(0);
      expect(steps, variant).toEqual([]);
      expect(readUpdateCheckState(env)?.autoUpdatedTo, variant).toBeUndefined();
    }
  });

  it("never installs a version the user rolled back from, but a repaired one with a lower number arrives", async () => {
    const { prefix, method, env } = npmInstall();
    const skipped = { skippedVersion: "2.0.0", alsoSkipped: ["1.4.0"] };
    mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
    const day = async (latest: string): Promise<string | undefined> => {
      persistUpdateCheckState({ lastCheck: 1, installedBy: "npm" }, env);
      const s = seams([], {
        fetchLatestVersion: async () => latest,
        runStep: (step) => {
          if (step.tool === "npm") writeNpmInstall(step.prefix, latest);
          return { status: 0 };
        },
      });
      await runPackageManagerUpdate({ args: ["--check", "--background"], io: capture(env).io, env, method, seams: s });
      return defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env);
    };
    persistUpdateCheckState(skipped, env);
    expect(await day("2.0.0")).toBe("1.0.1");
    expect(await day("1.4.0")).toBe("1.0.1"); // 2.0.0 was withdrawn
    expect(await day("1.4.1")).toBe("1.4.1");
    expect(readUpdateCheckState(env)).toMatchObject({ ...skipped, autoUpdatedTo: "1.4.1" });
  });

  it("asks once more under the lock, and once more just before the switch", async () => {
    for (const variant of ["under-the-lock", "before-the-switch"] as const) {
      const { prefix, method, env } = npmInstall();
      const turnOff = (): void =>
        writeFileSync(path.join(env["OMEGA_HOME"]!, "config.json"), JSON.stringify({ autoUpdate: false }));
      const steps: PackageManagerStep[] = [];
      let first = true;
      const s = seams(steps, {
        // The last thing the first question looks at, before the lock is taken.
        writable: (dir) => {
          if (variant === "under-the-lock" && first && dir === path.join(prefix, "bin")) {
            first = false;
            turnOff();
          }
          return true;
        },
        publishedSize: async () => {
          if (variant === "before-the-switch") turnOff();
          return undefined;
        },
      });
      await runPackageManagerUpdate({ args: ["--check", "--background"], io: capture(env).io, env, method, seams: s });
      expect(steps.length, variant).toBe(variant === "under-the-lock" ? 0 : 1);
      expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env), variant).toBe("1.0.1");
      expect(readUpdateCheckState(env)?.autoUpdatedTo, variant).toBeUndefined();
    }
  });

  it("puts nothing beside open windows when the folder of the omega command cannot be written", async () => {
    const { prefix, method, env } = npmInstall();
    const steps: PackageManagerStep[] = [];
    const writable = (dir: string): boolean => dir !== path.join(prefix, "bin");
    const isOpen = async (): Promise<boolean> => false; // the window outlives the wait
    await runPackageManagerUpdate({ args: ["--check", "--background"], io: capture(env).io, env, method, seams: seams(steps, { writable, waitForLauncherExit: isOpen }) });
    expect(steps).toEqual([]);
    expect(readUpdateCheckState(env)?.notReady).toBeUndefined();
    // Typed by a person: npm's own place needs no change of the command. A place beside open windows would.
    const update = async (others: readonly number[]): Promise<string> => {
      const out = capture(env);
      await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams: seams([], { writable, otherInstallProcesses: () => others }) });
      return out.text();
    };
    expect(await update([4242])).toContain("  ! another omega process runs from this install. Restart it afterwards.\n");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.4.0");
  });

  it("a check a person types does not forget that a version did not start here", async () => {
    const { method, env } = npmInstall();
    mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
    const check = async (notReady: string): Promise<unknown> => {
      writeFileSync(
        path.join(env["OMEGA_HOME"]!, "update-check.json"),
        JSON.stringify({ lastCheck: 1, latestVersion: notReady, installedBy: "npm", notReady: { version: notReady, why: "start" } }),
      );
      await runPackageManagerUpdate({ args: ["--check"], io: capture(env).io, env, method, seams: seams([]) });
      return readUpdateCheckState(env)?.notReady;
    };
    expect(await check("1.4.0")).toEqual({ version: "1.4.0", why: "start" });
    expect(await check("1.3.0")).toBeUndefined();
  });

  it("does not update when another update holds the lock, or when npm fails", async () => {
    for (const variant of ["locked", "npm-fails"] as const) {
      const { method, env } = npmInstall();
      if (variant === "locked") mkdirSync(autoUpdateLockPath(env), { recursive: true });
      if (variant === "locked")
        writeFileSync(
          path.join(autoUpdateLockPath(env), "owner.json"),
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        );
      const steps: PackageManagerStep[] = [];
      const s = seams(steps, {
        lockWaitMs: 0,
        ...(variant === "npm-fails"
          ? {
              runStep: (step: PackageManagerStep) => {
                steps.push(step);
                return { status: 1 };
              },
            }
          : {}),
      });
      expect(
        await runPackageManagerUpdate({
          args: ["--check", "--background"],
          io: capture(env).io,
          env,
          method,
          seams: s,
        }),
      ).toBe(0);
      expect(steps.length, variant).toBe(variant === "npm-fails" ? 1 : 0);
      expect(readUpdateCheckState(env)).toMatchObject({ latestVersion: "1.4.0", updateAvailable: true, installedBy: "npm" });
      expect(readUpdateCheckState(env)?.autoUpdatedTo, variant).toBeUndefined();
    }
  });

  it("honours every opt-out, CI, a rolled-back version and an unwritable prefix: notice only", () => {
    const { method } = npmInstall();
    const ok = { platform: "linux" as const, writable: () => true, skipped: false };
    expect(backgroundUpdateRefusal(method, "1.4.0", {}, ok)).toBeUndefined();
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_NO_AUTO_UPDATE: "1" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_AUTO_UPDATE: "0" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_NO_UPDATE_CHECK: "1" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_OFFLINE: "1" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { CI: "true" }, ok)).toBe("CI");
    expect(backgroundUpdateRefusal(method, "1.4.0", {}, { ...ok, skipped: true })).toBe(
      "the user rolled back from 1.4.0",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", {}, { ...ok, writable: () => false })).toBe(
      "the npm prefix is not writable",
    );
    expect(
      backgroundUpdateRefusal(
        { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1" },
        "1.4.0",
        {},
        ok,
      ),
    ).toBe("a project's own copy is the project's");
  });

  it("writes to the log when the npm prefix cannot be written; not for the user's own choice", async () => {
    for (const [overrides, extra, reason] of [
      [{ writable: () => false }, {}, "the npm prefix is not writable"],
      [{}, { OMEGA_NO_AUTO_UPDATE: "1" }, undefined],
    ] as const) {
      const { method, env } = npmInstall();
      const steps: PackageManagerStep[] = [];
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: capture(env).io,
        env: { ...env, ...extra },
        method,
        seams: seams(steps, overrides),
      });
      expect(steps).toEqual([]);
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      expect(existsSync(log) ? readFileSync(log, "utf8").replace(/^\S+ /u, "") : undefined).toBe(
        reason === undefined
          ? undefined
          : `omega 1.0.1 was not updated to 1.4.0: ${reason}. omega 1.0.1 is still installed.\n`,
      );
    }
  });

  it("autoUpdate:false in ~/.omega/config.json keeps the notice and runs nothing", async () => {
    const { method, env } = npmInstall();
    mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
    writeFileSync(
      path.join(env["OMEGA_HOME"]!, "config.json"),
      JSON.stringify({ autoUpdate: false }),
    );
    const steps: PackageManagerStep[] = [];
    expect(
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: capture(env).io,
        env,
        method,
        seams: seams(steps),
      }),
    ).toBe(0);
    expect(steps).toEqual([]);
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(
      "↑ omega 1.4.0 is available — run `omega update`",
    );
  });
});

describe("an update that cannot be completed on a global npm install", () => {
  function install(): { prefix: string; method: PackageManagerInstall; env: NodeJS.ProcessEnv } {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    writeNpmInstall(prefix, "1.0.1");
    writeFileSync(path.join(prefix, "lib/node_modules/@future-agi/omega/chunk"), "x".repeat(2 ** 20));
    return {
      prefix,
      method: { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1", prefix },
      env: { OMEGA_HOME: path.join(root, "home"), PATH: process.env["PATH"] },
    };
  }
  const cases: readonly { name: string; chat?: string; seams: PackageManagerSeams; reason: RegExp }[] = [
    {
      name: "a nearly full disk",
      seams: { freeBytes: () => 0 },
      reason: /it needs about \d+ MB free on the disk that holds .*, and 0 MB is free/u,
    },
    {
      name: "a new version whose chat does not load",
      chat: "echo 'resolveFlag is not a function' >&2; exit 1",
      seams: {},
      reason: /the new copy starts, but its chat does not start \(resolveFlag is not a function\)/u,
    },
    {
      name: "a failing npm",
      seams: { runStep: () => ({ status: 228 }) },
      reason: /npm failed \(exit 228\)/u,
    },
  ];
  it.each(cases)("$name: omega update says why, exits 1, and the old command works", async (c) => {
    const { prefix, method, env } = install();
    const out = capture(env);
    const code = await runPackageManagerUpdate({ args: ["--yes"], io: out.io, env, method, seams: seamsOf(c) });
    expect(code).toBe(1);
    expect(out.text()).toMatch(new RegExp(`✗ not updated: ${c.reason.source}\\.\\n`, "u"));
    expect(out.text()).toContain("omega 1.0.1 is still installed; nothing about it changed.");
    expect(out.text()).not.toContain("✓");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.0.1");
  });
  it.each(cases)("$name: the background update writes why to auto-update.log", async (c) => {
    const { prefix, method, env } = install();
    const out = capture(env);
    const code = await runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: out.io,
      env,
      method,
      seams: { ...seamsOf(c), otherInstallProcesses: () => [] },
    });
    expect([code, out.text()]).toEqual([0, ""]);
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
      new RegExp(`^\\S+Z omega 1\\.0\\.1 was not updated to 1\\.4\\.0: ${c.reason.source}\\. omega 1\\.0\\.1 is still installed\\.\\n$`, "u"),
    );
    expect(readUpdateCheckState(env)).toMatchObject({ updateAvailable: true }); // the notice stays
    expect(readUpdateCheckState(env)?.autoUpdatedTo).toBeUndefined();
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.0.1");
  });
  function seamsOf(c: (typeof cases)[number]): PackageManagerSeams {
    return {
      fetchLatestVersion: async () => "1.4.0",
      isServed: async () => true, isTakenBack: async () => false,
      publishedSize: async () => undefined,
      platform: "linux",
      runStep: (step) => {
        if (step.tool === "npm")
          writeNpmInstall(step.prefix, "1.4.0", c.chat === undefined ? {} : { chat: c.chat });
        return { status: 0 };
      },
      ...c.seams,
    };
  }
});
// A person's npm can hold back young versions (min-release-age, before); `@latest` then gives the newest one it allows.
describe("an npm that gives an older omega than the installed one", () => {
  function install(): {
    bin: string;
    method: PackageManagerInstall;
    env: NodeJS.ProcessEnv;
    npmRuns: () => number;
    seams: PackageManagerSeams;
  } {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    writeNpmInstall(prefix, "1.10.1");
    let runs = 0;
    return {
      bin: path.join(prefix, "bin", "omega"),
      method: { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.10.1", prefix },
      env: { OMEGA_HOME: path.join(root, "home"), PATH: process.env["PATH"] },
      npmRuns: () => runs,
      seams: {
        fetchLatestVersion: async () => "1.12.0",
        isServed: async () => true, isTakenBack: async () => false,
        publishedAt: async () => "2026-12-25T09:13:43.996Z",
        publishedSize: async () => undefined,
        waitForLauncherExit: async () => true,
        otherInstallProcesses: () => [],
        platform: "linux",
        runStep: (step) => {
          runs += 1;
          if (step.tool === "npm") writeNpmInstall(step.prefix, "1.9.0");
          return { status: 0 };
        },
      },
    };
  }

  it("omega update keeps the installed version and says why and when to try again", async () => {
    const { bin, method, env, seams } = install();
    const out = capture(env);
    expect(await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams })).toBe(1);
    const at = new Date("2026-12-25T09:13:43.996Z");
    const local = at.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
    expect(out.text()).toContain(
      "  ✗ not updated: npm gave omega 1.9.0, which is older than the installed 1.10.1.\n" +
        "    omega 1.10.1 is still installed; nothing about it changed.\n" +
        "    npm does this when its settings hold back new versions (min-release-age or before), or when its registry does not have them yet.\n" +
        `    omega 1.12.0 came out on ${local}. Run \`omega update\` again once it is old enough for them.\n`,
    );
    expect(out.text()).not.toContain("✓");
    expect(defaultProbeVersion(bin, env)).toBe("1.10.1");

    const unknown = capture(env);
    const noTime = { ...seams, publishedAt: async () => undefined };
    await runPackageManagerUpdate({ args: [], io: unknown.io, env, method, seams: noTime });
    expect(unknown.text()).toContain("    omega 1.12.0 is out. Run `omega update` again once");
  });

  it("the automatic update keeps it too, says nothing, and does not try again at the next start", async () => {
    const { bin, method, env, npmRuns, seams } = install();
    const out = capture(env);
    const args = ["--check", "--background"];
    expect(await runPackageManagerUpdate({ args, io: out.io, env, method, seams })).toBe(0);
    expect(out.text()).toBe("");
    expect(npmRuns()).toBe(1);
    expect(defaultProbeVersion(bin, env)).toBe("1.10.1");
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
      /omega 1\.10\.1 was not updated to 1\.12\.0: npm gave omega 1\.9\.0, which is older than the installed 1\.10\.1\. npm does this when .*\. omega 1\.10\.1 is still installed\.\n$/u,
    );
    expect(readUpdateCheckState(env)?.autoUpdatedTo).toBeUndefined();

    let started = 0;
    const next = capture(env);
    maybeShowUpdateNotice(next.io, tmpdir(), env, {
      spawn: () => {
        started += 1;
        return { unref: () => undefined };
      },
      detectMethod: () => method,
      interactive: true,
      running: "1.10.1",
    });
    expect(next.text()).toBe("↑ omega 1.12.0 is available — run `omega update`\n");
    expect(started).toBe(0);
  });
});

describe("the chat-launch refresh for package-manager installs", () => {
  const brew: PackageManagerInstall = {
    kind: "homebrew",
    formula: "future-agi/tap/omega",
    version: "1.0.1",
    prefix: "/opt/homebrew",
  };
  const npmGlobal: PackageManagerInstall = {
    kind: "npm-registry",
    packageName: "@future-agi/omega",
    version: "1.0.1",
    prefix: "/usr/local",
  };

  it("starts only for a person at a terminal, never in CI or a script", () => {
    for (const method of [brew, npmGlobal]) {
      for (const [interactive, extra, expected] of [
        [true, {}, 1],
        [false, {}, 0],
        [true, { CI: "1" }, 0],
        [true, { GITHUB_ACTIONS: "true" }, 0],
        [true, { OMEGA_OFFLINE: "1" }, 0],
      ] as const) {
        const env = { OMEGA_HOME: scratch(), ...extra };
        const spawn = vi.fn(
          (
            _command: string,
            _args: readonly string[],
            _options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
          ) => ({ unref: () => undefined }),
        );
        maybeShowUpdateNotice(capture(env).io, tmpdir(), env, {
          spawn,
          detectMethod: () => method,
          interactive,
        });
        expect(
          spawn,
          `${method.kind} interactive=${interactive} ${JSON.stringify(extra)}`,
        ).toHaveBeenCalledTimes(expected);
        if (expected === 1)
          expect(spawn.mock.calls[0]![1]).toEqual(
            expect.arrayContaining(["update", "--check", "--background"]),
          );
      }
    }
  });
});

describe("the command to run yourself", () => {
  it.each<[string, PackageManagerSeams]>([
    ["omega found no npm beside the Node it runs with. Run this yourself", { hasNpm: () => false, writable: () => true }],
    ["Run this in a terminal of an administrator", { writable: () => false }],
  ])("on Windows it stands alone when omega cannot run npm, and that is no failure: %s", async (why, seams) => {
    const env = { OMEGA_HOME: path.join(scratch(), "home") };
    const { io, text } = capture(env);
    const method = { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1", prefix: "C:\\npm" } as const;
    const run = { args: [], io, env, method };
    expect(await runPackageManagerUpdate({ ...run, seams: { ...seams, platform: "win32" } })).toBe(0);
    expect(text()).toContain(why);
    expect(text().split("\n")).toContain("npm.cmd i -g --prefix C:\\npm @future-agi/omega@latest");
  });

  it("names npm.cmd on Windows, which PowerShell runs under its default policy", () => {
    const step: PackageManagerStep = { tool: "npm", prefix: "/opt/npm", packageName: "omega" };
    expect(stepLine(step, "win32").split(" ")[0]).toBe("npm.cmd");
    expect(stepLine(step, "linux").split(" ")[0]).toBe("npm");
  });
});
