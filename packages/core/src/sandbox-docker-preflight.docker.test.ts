import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { isDockerExecutableTrustError } from "./sandbox-docker-preflight.js";

/**
 * LIVE checks, in a real container, of the two DockerSandbox fixes that used to fail silently or break
 * (opt-in: OMEGA_SANDBOX_DOCKER_LIVE=1, needs a Docker runtime and the alpine:3.19 image):
 *
 * - A Docker CLI reached through a symlink (Homebrew's and Docker Desktop's `docker` are symlinks) runs
 *   real containers; a pinned or dangling symlink is refused with an error that names the link before
 *   any Docker call.
 * - A root the runtime does not share with its VM (Colima shares only the home folder, so a root in the
 *   system temporary folder is not shared) fails the run loudly, naming the root and how to share it,
 *   and nothing is lost: the command never starts, no write goes to the VM's empty stand-in folder, no
 *   container is left behind, and files already in the root stay.
 *
 * The keyless twin, with a stand-in Docker CLI, is sandbox-docker-loud-failures.test.ts.
 *
 *   DOCKER_CONTEXT=colima OMEGA_SANDBOX_DOCKER_LIVE=1 pnpm --filter @omega/core exec vitest run src/sandbox-docker-preflight.docker.test.ts
 *
 * The unshared-root case needs a runtime that shares the home folder but not the temporary folder
 * (Colima's default); it is skipped, with the reason, when the temporary folder turns out to be shared.
 */
const live = process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1";
let securityOptions: unknown;
if (live) {
  try { securityOptions = JSON.parse(docker(["info", "--format", "{{json .SecurityOptions}}"])); } catch { /* no runtime */ }
}
const remapped = Array.isArray(securityOptions) && securityOptions.some((entry: unknown) =>
  typeof entry === "string" && (entry === "name=userns" || entry.startsWith("name=userns,")));
const remappedMessage = (root: string) => `DockerSandbox root ${root} is not usable on this Docker daemon: it runs with ` +
  "user-namespace remapping (userns-remap), so a container running as your user is a different user on the host " +
  "and cannot read or write the folder. Set userNamespace: \"host\" in the sandbox policy to run its containers in " +
  "the host's user namespace as your user, or use a Docker daemon without userns-remap.";
const IMAGE = "alpine:3.19";
const scratch: string[] = [];
let sharedBase: string;
let realDocker: string;

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
}

/** Containers (any state) that mount `root`: none may outlive a run. */
function containersMounting(root: string): string[] {
  return docker(["ps", "-a", "-q", "--no-trunc", "--filter", `volume=${path.resolve(root)}`]).split("\n").filter(Boolean);
}

/** What the runtime's VM holds at `root`, read through a throwaway container (the host is not asked). */
function runtimeView(root: string): string[] {
  const name = `omega-preflight-view-${randomBytes(4).toString("hex")}`;
  const out = docker(["run", "--rm", "--name", name, "--network", "none", "-v", `${path.resolve(root)}:/view:ro`, IMAGE, "ls", "-A", "/view"]);
  return out.split("\n").filter(Boolean);
}

/** Removes the empty stand-in folder a runtime made for an unshared root, through a throwaway container. */
function removeRuntimeStandIn(root: string): void {
  const resolved = path.resolve(root);
  const name = `omega-preflight-clean-${randomBytes(4).toString("hex")}`;
  try {
    docker(["run", "--rm", "--name", name, "--network", "none", "-v", `${path.dirname(resolved)}:/parent`, IMAGE, "rm", "-rf", `/parent/${path.basename(resolved)}`]);
  } catch {
    // Best effort: the stand-in is an empty folder inside the runtime's VM.
  }
}

function sandbox(root: string, extra: Record<string, unknown> = {}): DockerSandbox {
  return new DockerSandbox({
    mode: "docker", image: IMAGE, root, network: "none", inheritEnv: false,
    commandAllowlist: ["sh", "cat", "ls"], memory: "64m", cpus: 0.5, timeoutMs: 30_000, ...extra
  } as never);
}

describe.skipIf(!live || securityOptions === undefined)("DockerSandbox preflight (live container)", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    // Under the repository, which a runtime that shares the home folder shares.
    sharedBase = path.join(process.cwd(), "..", "..", ".omega", "tmp", "sandbox-preflight-tests");
    await mkdir(sharedBase, { recursive: true });
    realDocker = realpathSync(execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim());
  });
  afterAll(async () => {
    for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function sharedRoot(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(sharedBase, prefix));
    scratch.push(dir);
    return dir;
  }

  it.skipIf(!remapped)("PDK-LIVE-REMAPPED-REFUSES: a private root refuses before the command", async () => {
    const root = await sharedRoot("userns-private-");
    await chmod(root, 0o700);
    const error: unknown = await sandbox(root).run({ command: "sh", args: ["-c", "echo unexpected > made.txt"] })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error, "PDK-LIVE-REMAPPED-REFUSES: refuses rather than returning a permission error").toBeInstanceOf(Error);
    expect((error as Error).message).toBe(remappedMessage(path.resolve(root)));
    expect(await readdir(root)).toEqual([]);
    expect(containersMounting(root)).toEqual([]);
  });

  it("PDK-LIVE-ACCESSIBLE-RUNS: a world-accessible root writes through to the host", async () => {
    const root = await sharedRoot("userns-accessible-");
    await chmod(root, 0o777);
    const originalRun = LocalSandbox.prototype.run;
    const infoCalls: string[][] = [];
    LocalSandbox.prototype.run = async function (command) {
      if (command.command === realDocker && command.args?.[0] === "info") infoCalls.push([...command.args]);
      return originalRun.call(this, command);
    };
    try {
      const result = await sandbox(root, { dockerExecutable: realDocker }).run({ command: "sh", args: ["-c", "echo reached-host > made.txt"] });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(await readFile(path.join(root, "made.txt"), "utf8")).toBe("reached-host\n");
      expect(infoCalls, "PDK-LIVE-ACCESSIBLE-RUNS: daemon detection performed").toEqual([["info", "--format", "{{json .SecurityOptions}}"]]);
      expect(await readdir(root)).toEqual(["made.txt"]);
      expect(containersMounting(root)).toEqual([]);
    } finally {
      LocalSandbox.prototype.run = originalRun;
    }
  });

  it("a Docker CLI reached through a symlink runs real containers, both ways through the shared root", async () => {
    const dir = await sharedRoot("link-");
    const link = path.join(dir, "bin", "docker");
    await mkdir(path.dirname(link));
    await symlink(realDocker, link);
    const root = path.join(dir, "root");
    await mkdir(root);
    await chmod(root, 0o777); // These CLI tests need an accessible root on remapped daemons too.
    const s = sandbox(root, { dockerExecutable: link });
    await s.writeFile("from-host.txt", "hello-through-the-link");
    const result = await s.run({ command: "sh", args: ["-c", "cat from-host.txt; echo made-in-container > made.txt"] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("hello-through-the-link");
    expect((await readFile(path.join(root, "made.txt"), "utf8")).trim()).toBe("made-in-container");
    expect((await readdir(root)).filter((name) => name.startsWith(".omega-mount-probe-"))).toEqual([]);
    expect(containersMounting(root)).toEqual([]);
  });

  it("the CLI on PATH, itself a symlink here, works when passed as dockerExecutable", async () => {
    const onPath = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();
    const root = path.join(await sharedRoot("path-"), "root");
    await mkdir(root);
    await chmod(root, 0o777); // These CLI tests need an accessible root on remapped daemons too.
    const result = await sandbox(root, { dockerExecutable: onPath }).run({ command: "sh", args: ["-c", "echo ok > ok.txt; cat ok.txt"] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("ok");
    expect(existsSync(path.join(root, "ok.txt"))).toBe(true);
  });

  it("a pinned symlink is refused when the sandbox is built, naming the link and its target, before any Docker call", async () => {
    const dir = await sharedRoot("pinned-");
    const link = path.join(dir, "docker");
    await symlink(realDocker, link);
    const sha256 = createHash("sha256").update(readFileSync(realDocker)).digest("hex");
    let error: unknown;
    try {
      sandbox(path.join(dir, "root"), { dockerExecutable: { path: link, sha256 } });
    } catch (caught) {
      error = caught;
    }
    expect(isDockerExecutableTrustError(error), String(error)).toBe(true);
    expect((error as Error).message).toContain(link);
    expect((error as Error).message).toContain(realDocker);
  });

  it("a dangling symlink is refused when the sandbox is built, naming the link and the fix", async () => {
    const dir = await sharedRoot("dangling-");
    const link = path.join(dir, "docker");
    await symlink(path.join(dir, "no-such-docker"), link);
    let error: unknown;
    try {
      sandbox(path.join(dir, "root"), { dockerExecutable: link });
    } catch (caught) {
      error = caught;
    }
    expect(isDockerExecutableTrustError(error), String(error)).toBe(true);
    expect((error as Error).message).toContain(link);
    expect((error as Error).message).toMatch(/realpath/);
  });

  it("a root the runtime does not share fails loudly, names the root, and loses nothing", async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-docker-unshared-"));
    scratch.push(root);
    await chmod(root, 0o777); // Isolate visibility from userns access in the positive control.
    // Positive control: the runtime really does not see this folder (a shared temporary folder would).
    await mkdir(path.join(root, "seen-by-host"));
    const seenByRuntime = runtimeView(root).includes("seen-by-host");
    try {
      if (seenByRuntime) {
        context.skip("the runtime shares the temporary folder here, so there is no unshared root to test");
        return;
      }
      const s = sandbox(root);
      await s.writeFile("seed.txt", "seed-kept");
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        // The second attempt proves a failed probe is not remembered as a pass.
        const settled = await s.run({ command: "sh", args: ["-c", "cat seed.txt; echo lost-write > made.txt"] })
          .then((result) => ({ result }), (error: unknown) => ({ error }));
        expect("error" in settled, `attempt ${attempt}: the run returned instead of failing: ${JSON.stringify("result" in settled ? settled.result : null)}`).toBe(true);
        const failure = (settled as { error: unknown }).error;
        const message = failure instanceof Error ? failure.message : String(failure);
        expect(message).toContain(`DockerSandbox root ${path.resolve(root)} is not shared with the Docker runtime`);
        expect(message).toMatch(/colima start --edit/);
      }
      // Nothing lost: the host root holds only what was there, the runtime's stand-in folder is empty
      // (the command never ran there), and no container is left.
      expect((await readdir(root)).sort()).toEqual(["seed.txt", "seen-by-host"]);
      expect(await readFile(path.join(root, "seed.txt"), "utf8")).toBe("seed-kept");
      expect(existsSync(path.join(root, "made.txt"))).toBe(false);
      expect(runtimeView(root)).toEqual([]);
      expect(containersMounting(root)).toEqual([]);
    } finally {
      // Only a runtime that does not share the folder made a stand-in of its own; a shared one holds the real folder.
      if (!seenByRuntime) removeRuntimeStandIn(root);
    }
  });
});
