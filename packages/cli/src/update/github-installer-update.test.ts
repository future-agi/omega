import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatCommandIo } from "../chat/types.js";
import { installOwnerVerdict } from "./install-owner.js";
import { readInstallerReleaseSource } from "./installer-release-source.js";
import { classifyInstall, detectInstallMethod, runUpdateCommand } from "./update-command.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..", "..");
const INSTALL_REMOTE = path.join(REPO_ROOT, "scripts", "install-remote.sh");
const SWAP_SCRIPT = path.join(REPO_ROOT, "packages", "cli", "scripts", "apply-bundle-swap.sh");
const README_PATH = path.join(REPO_ROOT, "README.md");

const temps: string[] = [];
function scratch(prefix = "omega-gh-update-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (temps.length > 0) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureIo(env: NodeJS.ProcessEnv): { readonly io: ChatCommandIo; readonly text: () => string } {
  let out = "";
  return {
    io: {
      env,
      stdout: {
        write(chunk: string | Uint8Array): boolean {
          out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          return true;
        }
      }
    },
    text: () => out
  };
}

async function asEntry<T>(entry: string, body: () => Promise<T>): Promise<T> {
  const argv = [...process.argv];
  process.argv[1] = entry;
  try {
    return await body();
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
  }
}

/** Build a GitHub Releases style tarball carrying @future-agi/omega + omegaRelease, matching publish.yml. */
function buildGitHubReleaseTarball(
  root: string,
  version: string,
  options: { readonly includeSwapHelper?: boolean } = {}
): { readonly bytes: Buffer; readonly sha256: string; readonly filename: string } {
  const stage = path.join(root, `gh-stage-${version}`);
  const pkg = path.join(stage, "package");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    path.join(pkg, "package.json"),
    `${JSON.stringify(
      {
        name: "@future-agi/omega",
        version,
        type: "module",
        bin: { omega: "./omega-launch.cjs" },
        omegaRelease: {
          schemaVersion: 1,
          published: {
            cli: "@future-agi/omega",
            core: "@future-agi/omega-core",
            sdk: "@future-agi/omega-sdk"
          }
        }
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    path.join(pkg, "omega-launch.cjs"),
    `#!/usr/bin/env node\nif (process.argv.includes("--version")) { process.stdout.write(${JSON.stringify(`${version}\n`)}); process.exit(0); }\n`,
    { mode: 0o755 }
  );
  writeFileSync(path.join(pkg, "omega.mjs"), `// bundle entry ${version}\n`);
  writeFileSync(path.join(pkg, "held-name-guard.cjs"), "// guard\n");
  if (options.includeSwapHelper !== false) {
    copyFileSync(SWAP_SCRIPT, path.join(pkg, "apply-bundle-swap.sh"));
    chmodSync(path.join(pkg, "apply-bundle-swap.sh"), 0o755);
  }

  const filename = `omega-cli-${version}.tar.gz`;
  const archivePath = path.join(stage, filename);
  execFileSync("tar", ["-czf", archivePath, "-C", stage, "package"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" }
  });
  const bytes = readFileSync(archivePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256, filename };
}

describe("GitHub Releases standalone installer classification & end-to-end self-update / rollback", { timeout: 60_000 }, () => {
  it("classifyInstall treats installer-owned bundles as npm-bundle even with omegaRelease, while unowned npm installs stay npm-registry", () => {
    const manifest = {
      name: "@future-agi/omega",
      version: "1.0.1",
      bin: { omega: "./omega-launch.cjs" },
      publishedAs: "@future-agi/omega"
    };
    expect(
      classifyInstall({
        entryPath: "/home/u/.local/share/omega/node_modules/@omega/cli/omega.mjs",
        nearestPackage: manifest,
        ownedByInstaller: true
      })
    ).toEqual({ kind: "npm-bundle", version: "1.0.1" });

    expect(
      classifyInstall({
        entryPath: "/home/u/.local/share/omega/node_modules/@omega/cli/omega-launch.cjs",
        nearestPackage: manifest,
        ownedByInstaller: true
      })
    ).toEqual({ kind: "npm-bundle", version: "1.0.1" });

    expect(
      classifyInstall({
        entryPath: "/usr/local/lib/node_modules/@future-agi/omega/omega.mjs",
        nearestPackage: manifest,
        ownedByInstaller: false
      })
    ).toEqual({ kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1" });
  });

  it("install-remote.sh --github installs a self-updating bundle that passes --check, --yes, and rollback", async () => {
    const root = scratch();
    // Initial installed copy omits apply-bundle-swap.sh so Vitest executes the checkout's own
    // packages/cli/scripts/apply-bundle-swap.sh via execOwnShellScript; v2 includes it so the
    // swap helper's artifact completeness check passes on the upgraded tarball.
    const v1 = buildGitHubReleaseTarball(root, "1.0.1", { includeSwapHelper: false });
    const v2 = buildGitHubReleaseTarball(root, "1.0.2", { includeSwapHelper: true });
    let latest = v1;

    const server = createServer((req, res) => {
      if (req.url === "/future-agi/omega/releases/latest/download/SHA256SUMS.txt") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(`${latest.sha256}  ${latest.filename}\n`);
        return;
      }
      if (req.url === `/future-agi/omega/releases/latest/download/${latest.filename}`) {
        res.writeHead(200, { "content-type": "application/gzip" });
        res.end(latest.bytes);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const ghBase = `http://127.0.0.1:${port}`;
    const installDir = path.join(root, "share", "omega");
    const binDir = path.join(root, "bin");
    const homeDir = path.join(root, "home");
    const omegaHome = path.join(root, "omega-home");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(omegaHome, { recursive: true });

    try {
      const installCode = await new Promise<number | null>((resolve) =>
        spawn("sh", [INSTALL_REMOTE, "--github"], {
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: homeDir,
            TMPDIR: root,
            OMEGA_GITHUB_BASE_URL: ghBase,
            OMEGA_BIN_DIR: binDir,
            OMEGA_INSTALL_DIR: installDir
          },
          stdio: "ignore"
        }).once("exit", resolve)
      );
      expect(installCode).toBe(0);

      const pkgDir = path.join(installDir, "node_modules", "@omega", "cli");
      const entryMjs = path.join(pkgDir, "omega.mjs");
      const launcher = path.join(pkgDir, "omega-launch.cjs");

      expect(installOwnerVerdict(pkgDir)).toEqual({ ok: true, installRoot: installDir });
      expect(readInstallerReleaseSource(pkgDir)).toEqual({
        baseUrl: `${ghBase}/future-agi/omega/releases`,
        channel: "github"
      });

      // Must classify as npm-bundle (NOT npm-registry) for both omega.mjs and the PATH symlink.
      expect(detectInstallMethod(entryMjs)).toEqual({ kind: "npm-bundle", version: "1.0.1" });
      expect(detectInstallMethod(path.join(binDir, "omega"))).toEqual({ kind: "npm-bundle", version: "1.0.1" });

      const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "", HOME: homeDir, OMEGA_HOME: omegaHome };
      const seams = { installAnchor: pathToFileURL(entryMjs).href };

      await asEntry(entryMjs, async () => {
        // 1. Already up to date against v1.0.1
        const checkCurrent = captureIo(env);
        expect(await runUpdateCommand(["--check"], checkCurrent.io, detectInstallMethod(entryMjs), seams), checkCurrent.text()).toBe(0);
        expect(checkCurrent.text()).toContain("already up to date (omega 1.0.1)");
        expect(checkCurrent.text()).not.toContain("installed by npm");

        // 2. Publish v1.0.2 → --check reports update available
        latest = v2;
        const checkNew = captureIo(env);
        expect(await runUpdateCommand(["--check"], checkNew.io, detectInstallMethod(entryMjs), seams), checkNew.text()).toBe(0);
        expect(checkNew.text()).toContain("omega 1.0.2 is available (you have 1.0.1)");

        // 3. --yes verifies SHA-256 and swaps atomically via real apply-bundle-swap.sh
        const apply = captureIo(env);
        expect(await runUpdateCommand(["--yes"], apply.io, detectInstallMethod(entryMjs), seams), apply.text()).toBe(0);
        expect(apply.text()).toContain("updated omega 1.0.1 → 1.0.2");
        expect(apply.text()).toContain("kept omega 1.0.1");
        expect(execFileSync(process.execPath, [launcher, "--version"], { encoding: "utf8" }).trim()).toBe("1.0.2");

        // 4. rollback swaps back to 1.0.1
        const rollback = captureIo(env);
        expect(await runUpdateCommand(["rollback"], rollback.io, detectInstallMethod(entryMjs), seams), rollback.text()).toBe(0);
        expect(rollback.text()).toContain("rolled back omega 1.0.2 → 1.0.1");
        expect(execFileSync(process.execPath, [launcher, "--version"], { encoding: "utf8" }).trim()).toBe("1.0.1");
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("install.sh bundle copy without release source exits 1 with no network request and prints guidance matching README", async () => {
    const root = scratch();
    const installDir = path.join(root, "share", "omega");
    const pkgDir = path.join(installDir, "node_modules", "@omega", "cli");
    const binDir = path.join(installDir, "node_modules", ".bin");
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@omega/cli", version: "1.0.1", type: "module", bin: { omega: "./omega-launch.cjs" } })
    );
    writeFileSync(path.join(pkgDir, "omega.mjs"), "// entry\n");
    writeFileSync(path.join(pkgDir, "omega-launch.cjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
    symlinkSync("../@omega/cli/omega-launch.cjs", path.join(binDir, "omega"));
    writeFileSync(
      path.join(installDir, ".omega-install-owner"),
      `omega-cli-install-owner-v1\nid=local.1.1\ninstall=${installDir}\ncommand=${path.join(root, "bin", "omega")}\ntarget=${path.join(binDir, "omega")}\n`
    );

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const entryMjs = path.join(pkgDir, "omega.mjs");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: path.join(root, "omega-home") };
    const check = captureIo(env);

    await asEntry(entryMjs, async () => {
      const code = await runUpdateCommand(["--check"], check.io, detectInstallMethod(entryMjs));
      expect(code).toBe(1);
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(check.text()).toContain("no release server is configured");
    expect(check.text()).toContain("git pull && ./install.sh");
    expect(check.text()).toContain("install-remote.sh");
    expect(check.text()).toContain("OMEGA_RELEASE_BASE_URL");

    const readme = readFileSync(README_PATH, "utf8");
    expect(readme).toContain("git pull && ./install.sh");
    expect(readme).toContain("scripts/install-remote.sh --github");
    expect(readme).toContain("OMEGA_RELEASE_BASE_URL");
  });
});
