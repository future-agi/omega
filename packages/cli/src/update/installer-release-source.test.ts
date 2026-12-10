import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { INSTALL_OWNER_FILE, INSTALL_OWNER_VERSION, installOwnerVerdict } from "./install-owner.js";
import {
  parseInstallerReleaseSource,
  readInstallerReleaseSource,
  RELEASE_SOURCE_FILE,
  RELEASE_SOURCE_VERSION,
  withInstallerReleaseSource
} from "./installer-release-source.js";

const INSTALLER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "scripts", "install-remote.sh");
const roots: string[] = [];

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-release-source-")));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const source = (base: string, channel = "stable") => `${RELEASE_SOURCE_VERSION}\nbase=${base}\nchannel=${channel}\n`;

/** An install laid out as install.sh and the release installer lay it out, with or without its receipt. */
function install(root: string, { receipt = true, recorded = source("https://releases.futureagi.com") }: { receipt?: boolean; recorded?: string | null } = {}): string {
  const pkg = path.join(root, "node_modules", "@omega", "cli");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", bin: { omega: "./omega-launch.cjs" } }));
  if (receipt) {
    const lines = [INSTALL_OWNER_VERSION, "id=remote.1.2", `install=${root}`, "command=/home/u/.local/bin/omega", `target=${path.join(root, "node_modules", ".bin", "omega")}`];
    writeFileSync(path.join(root, INSTALL_OWNER_FILE), `${lines.join("\n")}\n`);
  }
  if (recorded !== null) writeFileSync(path.join(root, RELEASE_SOURCE_FILE), recorded);
  return pkg;
}

describe("parseInstallerReleaseSource: exactly the installer's three lines, under the installer's URL rule", () => {
  it("reads base and channel", () => {
    expect(parseInstallerReleaseSource(source("https://releases.futureagi.com/", "beta"))).toEqual({ baseUrl: "https://releases.futureagi.com", channel: "beta" });
    expect(parseInstallerReleaseSource(source("http://127.0.0.1:48799"))).toEqual({ baseUrl: "http://127.0.0.1:48799", channel: "stable" });
  });

  it("refuses another version, extra lines, plain http off this machine, a non-http scheme and a bad channel", () => {
    for (const text of [
      source("https://releases.futureagi.com").replace(RELEASE_SOURCE_VERSION, "omega-release-source-v2"),
      `${source("https://releases.futureagi.com")}extra=1\n`,
      source("http://releases.example.com"),
      source("ftp://releases.futureagi.com"),
      source("https://releases.futureagi.com", "../stable"),
      ""
    ]) {
      expect(parseInstallerReleaseSource(text), text).toBeUndefined();
    }
  });
});

describe("readInstallerReleaseSource: only beside an install whose receipt the update accepts", () => {
  it("reads the recorded source of an owned install", () => {
    const root = scratch();
    expect(readInstallerReleaseSource(install(root))).toEqual({ baseUrl: "https://releases.futureagi.com", channel: "stable" });
  });

  it("ignores a recorded source beside an install with no receipt, and a source file that is a symlink", () => {
    const unowned = scratch();
    expect(readInstallerReleaseSource(install(unowned, { receipt: false }))).toBeUndefined();
    const linked = scratch();
    const pkg = install(linked, { recorded: null });
    writeFileSync(path.join(linked, "elsewhere"), source("https://releases.futureagi.com"));
    symlinkSync(path.join(linked, "elsewhere"), path.join(linked, RELEASE_SOURCE_FILE));
    expect(readInstallerReleaseSource(pkg)).toBeUndefined();
  });
});

describe("withInstallerReleaseSource: the recorded server is the lowest-precedence source", () => {
  it("fills in base and channel when nothing else names a server", () => {
    const root = scratch();
    const env = withInstallerReleaseSource({ OMEGA_HOME: path.join(root, "home") }, install(root, { recorded: source("https://releases.futureagi.com", "beta") }));
    expect(env["OMEGA_RELEASE_BASE_URL"]).toBe("https://releases.futureagi.com");
    expect(env["OMEGA_RELEASE_CHANNEL"]).toBe("beta");
  });

  it("the environment and ~/.omega/config.json win; a named channel is kept", () => {
    const root = scratch();
    const pkg = install(root);
    const fromEnv = { OMEGA_HOME: path.join(root, "home"), OMEGA_RELEASE_BASE_URL: "https://mirror.futureagi.com" };
    expect(withInstallerReleaseSource(fromEnv, pkg)).toBe(fromEnv);
    mkdirSync(path.join(root, "home"), { recursive: true });
    writeFileSync(path.join(root, "home", "config.json"), JSON.stringify({ releaseBaseUrl: "https://config.futureagi.com" }));
    const fromConfig = { OMEGA_HOME: path.join(root, "home") };
    expect(withInstallerReleaseSource(fromConfig, pkg)).toBe(fromConfig);
    writeFileSync(path.join(root, "home", "config.json"), JSON.stringify({ releaseChannel: "nightly" }));
    const channelOnly = withInstallerReleaseSource({ OMEGA_HOME: path.join(root, "home") }, pkg);
    expect(channelOnly["OMEGA_RELEASE_BASE_URL"]).toBe("https://releases.futureagi.com");
    expect(channelOnly["OMEGA_RELEASE_CHANNEL"]).toBeUndefined();
  });
});

describe("the release installer and the update agree on the layout and both receipts", () => {
  it("scripts/install-remote.sh writes an install that installOwnerVerdict accepts and whose recorded server this module reads", async () => {
    const root = scratch();
    const pkgDir = path.join(root, "bundle", "package");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.7", bin: { omega: "./omega-launch.cjs" } }, null, 2));
    writeFileSync(path.join(pkgDir, "omega-launch.cjs"), "#!/usr/bin/env node\nprocess.stdout.write('0.0.7\\n');\n", { mode: 0o755 });
    const tarball = path.join(root, "bundle", "b.tgz");
    execFileSync("tar", ["-czf", tarball, "-C", path.join(root, "bundle"), "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const bytes = readFileSync(tarball);
    const server = createServer((request, response) => {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (request.url === "/beta/latest.json") response.end(JSON.stringify({ version: "0.0.7", url: `${base}/beta/b.tgz`, sha256: createHash("sha256").update(bytes).digest("hex") }));
      else if (request.url === "/beta/b.tgz") response.end(bytes);
      else response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const env = { PATH: process.env["PATH"] ?? "", HOME: path.join(root, "home"), TMPDIR: root, OMEGA_BIN_DIR: path.join(root, "bin"), OMEGA_INSTALL_DIR: path.join(root, "share", "omega") };
      const code = await new Promise<number | null>((resolve) => spawn("sh", [INSTALLER, "--base-url", base, "--channel", "beta"], { env, stdio: "ignore" }).once("exit", resolve));
      expect(code).toBe(0);
      const installRoot = path.join(root, "share", "omega");
      const pkg = path.join(installRoot, "node_modules", "@omega", "cli");
      expect(installOwnerVerdict(pkg)).toEqual({ ok: true, installRoot });
      expect(readInstallerReleaseSource(pkg)).toEqual({ baseUrl: base, channel: "beta" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
