/**
 * LIVE: a command and a service that start in a folder that is not there yet, in a real container. Docker makes such a folder as root.
 * Opt-in: `OMEGA_TEST_LIVE_DOCKER=1` (or the CI live-container job's `OMEGA_SANDBOX_DOCKER_LIVE=1`) and a reachable Docker.
 */
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandbox } from "../../sandbox.js";
import { createContainerSandboxProvider } from "./provider.js";

const IMAGE =
  process.env.OMEGA_TEST_LIVE_DOCKER_IMAGE ?? process.env.OMEGA_TEST_DOCKER_IMAGE ?? "alpine:3.20";
/** Root deletes a folder of root, so only another user can show the fault. */
const live =
  (process.env.OMEGA_TEST_LIVE_DOCKER === "1" || process.env.OMEGA_SANDBOX_DOCKER_LIVE === "1") &&
  process.platform !== "win32" &&
  process.getuid?.() !== 0 &&
  dockerAnswers();

function dockerAnswers(): boolean {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: "pipe",
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!live)("a new work folder in a real container", { timeout: 120_000 }, () => {
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(
      path.join(process.env.OMEGA_TEST_LIVE_DOCKER_BASE ?? os.tmpdir(), "omega-work-folder-live-"),
    );
    await mkdir(path.join(base, "workspaces"), { mode: 0o700 });
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const SERVE =
    "while true; do printf 'HTTP/1.0 200 OK\\r\\n\\r\\n' | nc -l -p 8080 >/dev/null; done";

  it("is the user's in DockerSandbox: the command writes in it, and it can be deleted", async () => {
    const root = path.join(base, "root");
    await mkdir(root);
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: IMAGE,
      root,
      network: "none",
      timeoutMs: 60_000,
    });
    const result = await sandbox.run({
      command: "sh",
      args: ["-c", "echo made > here && pwd"],
      cwd: "new/deep",
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: "/workspace/new/deep\n" });
    expect(statSync(path.join(root, "new")).uid).toBe(process.getuid?.());
    await sandbox.deleteDirectory("new", { recursive: true });
    expect(existsSync(path.join(root, "new"))).toBe(false);
  });

  it("does not keep a workspace of the provider from being destroyed", async () => {
    const baseDir = path.join(base, "workspaces");
    const provider = createContainerSandboxProvider({ baseDir, image: IMAGE });
    const workspace = await provider.createWorkspace({});
    const result = await provider.exec(workspace, {
      command: "sh",
      args: ["-c", "echo made > here && cat here"],
      cwd: "new/exec",
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: "made\n" });
    await provider.startService(workspace, {
      id: "web",
      command: "sh",
      argv: ["-c", SERVE],
      cwd: "new/service",
      ports: [{ containerPort: 8080 }],
    });
    expect(statSync(path.join(workspace.rootDir, "new", "service")).uid).toBe(process.getuid?.());
    await provider.destroyWorkspace(workspace);
    expect(existsSync(workspace.rootDir)).toBe(false);
    expect((await readdir(baseDir)).filter((name) => !name.startsWith("."))).toEqual([]);
  });
});
