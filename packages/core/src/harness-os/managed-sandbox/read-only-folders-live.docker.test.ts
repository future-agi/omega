/**
 * LIVE: a managed sandbox whose container made folders read-only sleeps, wakes up under a new manager and is destroyed.
 * Opt-in: `OMEGA_TEST_LIVE_DOCKER=1` (or the CI live-container job's `OMEGA_SANDBOX_DOCKER_LIVE=1`) and a reachable Docker.
 * The image is `OMEGA_TEST_LIVE_DOCKER_IMAGE`, else the CI job's `OMEGA_TEST_DOCKER_IMAGE`, else `alpine:3.20`.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { createContainerSandboxProvider } from "../../harness-os-sandbox-docker.js";
import { createManagedSandbox } from "./index.js";

const IMAGE =
  process.env.OMEGA_TEST_LIVE_DOCKER_IMAGE ?? process.env.OMEGA_TEST_DOCKER_IMAGE ?? "alpine:3.20";
/** Root removes a read-only folder as it is, so only another user can show the fault. */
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

describe.skipIf(!live)("read-only folders in a real container", { timeout: 180_000 }, () => {
  let base: string;
  let outside: string;
  beforeEach(async () => {
    base = await mkdtemp(
      path.join(process.env.OMEGA_TEST_LIVE_DOCKER_BASE ?? os.tmpdir(), "omega-read-only-"),
    );
    await mkdir(path.join(base, "workspaces"), { mode: 0o700 });
    outside = path.join(base, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "kept"), "kept");
    await chmod(outside, 0o555);
  });
  afterEach(async () => {
    await chmod(outside, 0o755);
    await rm(base, { recursive: true, force: true });
  });
  const manager = () =>
    createManagedSandbox({
      provider: createContainerSandboxProvider({
        baseDir: path.join(base, "workspaces"),
        image: IMAGE,
      }),
      artifacts: createArtifactFs({ root: path.join(base, "artifacts") }),
      rootDir: path.join(base, "managed"),
    });

  it.each([
    ["a folder", "chmod 555 mod/pkg mod"],
    ["the workspace itself", "chmod 555 mod/pkg mod ."],
  ])("%s", async (_what, close) => {
    let managed = manager();
    const { workspace } = await managed.allocate({
      id: "go",
      spec: { files: { "mod/pkg/file.go": "package pkg" } },
    });
    const made = await managed.exec("go", {
      command: "sh",
      args: ["-c", `ln -s "$1" mod/out && ln -s mod inside && ${close}`, "sh", outside],
    });
    expect([made.exitCode, made.stderr]).toEqual([0, ""]);
    expect((await lstat(path.join(workspace!.rootDir, "mod"))).mode & 0o777).toBe(0o555);

    const slept = await managed.hibernate("go");
    expect(slept.state).toBe("hibernated");
    expect(slept.snapshotRef?.metadata?.leftOut).toEqual([`mod/out -> ${outside}`]);
    expect(existsSync(workspace!.rootDir)).toBe(false);

    managed = manager();
    const awake = (await managed.resume("go")).workspace!.rootDir;
    expect(await readFile(path.join(awake, "inside/pkg/file.go"), "utf8")).toBe("package pkg");
    expect((await lstat(path.join(awake, "mod"))).mode & 0o777).toBe(0o555);
    await managed.destroy("go");
    expect(existsSync(awake)).toBe(false);
    expect([(await lstat(outside)).mode & 0o777, await readdir(outside)]).toEqual([
      0o555,
      ["kept"],
    ]);
  });
});
