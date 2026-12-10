// DockerSandbox fails loudly, with an error that names the path and the fix, when its Docker CLI is a
// symlink or missing, and when the container runtime does not share `root` (Colima shares only the
// home folder, so a `root` under the temporary folder used to mount as an empty folder, silently).
//
// No Docker daemon is needed: the Docker CLI is a stand-in file, and LocalSandbox.run, which the
// sandbox uses to call it, plays the daemon. The live counterparts are the "live Docker" tests in
// sandbox.test.ts.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox, type SandboxCommandResult, type SandboxRunCommand } from "./index.js";

const posixOnly = process.platform === "win32";
const originalLocalSandboxRun = LocalSandbox.prototype.run;
const scratch: string[] = [];

afterEach(async () => {
  LocalSandbox.prototype.run = originalLocalSandboxRun;
  for (const dir of scratch.splice(0)) {
    await chmod(dir, 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** A Docker CLI stand-in on disk: a regular executable file that is never really run. */
async function standInDocker(dir: string): Promise<string> {
  await mkdir(path.join(dir, "real"), { recursive: true });
  const file = path.join(dir, "real", "docker");
  await writeFile(file, "#!/bin/sh\nexit 99\n", "utf8");
  await chmod(file, 0o755);
  return realpath(file);
}

interface FakeDaemon {
  readonly calls: string[][];
  readonly commands: string[];
  containerPresent: boolean;
}

type CpHandler = (containerPath: string) => Pick<SandboxCommandResult, "exitCode" | "stdout" | "stderr">;

const ok = (stdout = ""): SandboxCommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, timeoutMs: 5_000 });

/**
 * Plays the Docker daemon for calls made with `docker`: `create` records the container, `container
 * inspect` reports it, `start` prints "ran", `rm` removes it and `cp` answers through `onCp`.
 */
function fakeDaemon(docker: string, onCp: CpHandler): FakeDaemon {
  const daemon: FakeDaemon = { calls: [], commands: [], containerPresent: false };
  let name = "";
  let labels: Record<string, string> = {};
  const id = createHash("sha256").update(docker).digest("hex");
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command: SandboxRunCommand) {
    if (command.command !== docker && !command.command.endsWith(`${path.sep}docker`)) {
      return originalLocalSandboxRun.call(this, command);
    }
    daemon.commands.push(command.command);
    const args = [...(command.args ?? [])];
    daemon.calls.push(args);
    if (args[0] === "create") {
      name = args[args.indexOf("--name") + 1]!;
      labels = {};
      args.forEach((arg, index) => {
        if (arg !== "--label") return;
        const [key, ...value] = args[index + 1]!.split("=");
        labels[key!] = value.join("=");
      });
      daemon.containerPresent = true;
      return ok(`${id}\n`);
    }
    if (args[0] === "container" && args[1] === "inspect") {
      return daemon.containerPresent
        ? ok(JSON.stringify([id, labels, { Running: false, Paused: false }]))
        : { exitCode: 1, stdout: "", stderr: `Error: No such container: ${name}`, timedOut: false, timeoutMs: 5_000 };
    }
    if (args[0] === "start") return ok("ran\n");
    if (args[0] === "rm") daemon.containerPresent = false;
    if (args[0] === "cp") {
      const [container, containerPath] = args[1]!.split(/:(.*)/s);
      expect(container).toBe(id);
      expect(args[2]).toBe("-");
      return { ...onCp(containerPath!), timedOut: false, timeoutMs: 5_000 };
    }
    return ok();
  };
  return daemon;
}

/** A daemon whose bind mount shows the host folder: the probe file is there while it exists on the host. */
const sharedMount = (root: string, containerRoot = "/workspace"): CpHandler => (containerPath) => {
  expect(path.posix.dirname(containerPath)).toBe(containerRoot);
  return existsSync(path.join(root, path.posix.basename(containerPath)))
    ? { exitCode: 0, stdout: "probe.tar", stderr: "" }
    : missingFile(containerPath);
};

/** A daemon that mounts an empty folder of its own, as Colima does for a folder it does not share. */
const unsharedMount: CpHandler = (containerPath) => missingFile(containerPath);

function missingFile(containerPath: string) {
  return { exitCode: 1, stdout: "", stderr: `Error response from daemon: Could not find the file ${containerPath} in container x` };
}

const subcommands = (daemon: FakeDaemon): string[] => daemon.calls.map((args) => args[0]!);

describe.skipIf(posixOnly)("DockerSandbox with a symlinked or missing Docker executable", () => {
  it("resolves a symlinked dockerExecutable to its real file when the sandbox is built", async () => {
    const dir = await scratchDir("omega-docker-symlink-");
    const real = await standInDocker(dir);
    await mkdir(path.join(dir, "bin"));
    const link = path.join(dir, "bin", "docker");
    await symlink(path.join("..", "real", "docker"), link);
    const root = await scratchDir("omega-docker-symlink-root-");
    const daemon = fakeDaemon(real, sharedMount(root));

    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: link });
    const result = await sandbox.run({ command: "sh", args: ["-c", "true"] });

    expect(result).toMatchObject({ exitCode: 0, stdout: "ran\n" });
    expect(daemon.commands.length).toBeGreaterThan(0);
    expect(new Set(daemon.commands)).toEqual(new Set([real]));
  });

  it("refuses a pinned symlink when the sandbox is built, naming the link, its target and the fix", async () => {
    const dir = await scratchDir("omega-docker-pinned-symlink-");
    const real = await standInDocker(dir);
    const link = path.join(dir, "docker");
    await symlink(real, link);
    const sha256 = createHash("sha256").update("#!/bin/sh\nexit 99\n").digest("hex");
    const build = () => new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root: dir,
      dockerExecutable: { path: link, sha256 }
    });
    expect(build).toThrow(`Docker executable ${link} is a symlink to ${real}.`);
    expect(build).toThrow(`set path to ${real}`);
  });

  it("fails every run on a missing Docker executable with one clear error, never an AggregateError", async () => {
    const dir = await scratchDir("omega-docker-missing-");
    const missing = path.join(dir, "docker");
    const root = await scratchDir("omega-docker-missing-root-");
    const daemon = fakeDaemon(missing, sharedMount(root));
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: missing });

    for (const attempt of [1, 2]) {
      const error = await sandbox.run({ command: "sh", args: ["-c", "true"] }).then(() => undefined, (e: unknown) => e);
      expect(error, `attempt ${attempt}`).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(AggregateError);
      expect((error as Error).message).toContain(`Docker executable ${missing} is missing or not executable`);
      expect((error as Error).message).toContain('realpath "$(command -v docker)"');
    }
    expect(daemon.calls).toEqual([]);
  });

  it("fails clearly when the executable is replaced by a symlink after the sandbox is built, and again on the next run", async () => {
    const dir = await scratchDir("omega-docker-swapped-");
    const real = await standInDocker(dir);
    const root = await scratchDir("omega-docker-swapped-root-");
    const daemon = fakeDaemon(real, sharedMount(root));
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: real });
    await expect(sandbox.run({ command: "sh", args: ["-c", "true"] })).resolves.toMatchObject({ exitCode: 0 });
    const callsBefore = daemon.calls.length;

    const moved = path.join(dir, "moved-docker");
    await rename(real, moved);
    await symlink(moved, real);

    for (const attempt of [1, 2]) {
      const error = await sandbox.run({ command: "sh", args: ["-c", "true"] }).then(() => undefined, (e: unknown) => e);
      expect(error, `attempt ${attempt}`).not.toBeInstanceOf(AggregateError);
      expect((error as Error).message).toContain(`Trusted Docker executable is not a regular non-symlink file: ${real}`);
      expect((error as Error).message).toContain("Pass dockerExecutable its real path");
    }
    expect(daemon.calls.length).toBe(callsBefore);
  });
});

describe.skipIf(posixOnly)("DockerSandbox checks that the container sees root", () => {
  it("checks a probe file through docker cp before the first command starts, then runs; later commands skip the check", async () => {
    const dir = await scratchDir("omega-docker-probe-");
    const docker = await standInDocker(dir);
    const root = await scratchDir("omega-docker-probe-root-");
    await writeFile(path.join(root, "notes.md"), "# notes\n");
    const daemon = fakeDaemon(docker, sharedMount(root, "/src"));
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      containerWorkspaceRoot: "/src",
      dockerExecutable: docker
    });

    await expect(sandbox.run({ command: "ls" })).resolves.toMatchObject({ exitCode: 0, stdout: "ran\n" });
    const first = subcommands(daemon);
    expect(first.filter((call) => call === "cp")).toHaveLength(1);
    expect(first.indexOf("create")).toBeLessThan(first.indexOf("cp"));
    expect(first.indexOf("cp")).toBeLessThan(first.indexOf("start"));
    const probe = daemon.calls.find((args) => args[0] === "cp")![1]!;
    expect(probe).toMatch(/^[a-f0-9]{64}:\/src\/\.omega-mount-probe-[a-f0-9]{16}$/);
    expect(await readdir(root)).toEqual(["notes.md"]);

    await expect(sandbox.run({ command: "ls" })).resolves.toMatchObject({ exitCode: 0 });
    expect(subcommands(daemon).filter((call) => call === "cp")).toHaveLength(1);
  });

  it("fails before the command starts when the runtime does not share root, naming root and how to share it", async () => {
    const dir = await scratchDir("omega-docker-unshared-");
    const docker = await standInDocker(dir);
    const root = await scratchDir("omega-docker-unshared-root-");
    const daemon = fakeDaemon(docker, unsharedMount);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: docker });

    for (const attempt of [1, 2]) {
      const error = await sandbox.run({ command: "sh", args: ["-c", "echo hi > out.txt"] })
        .then(() => undefined, (e: unknown) => e);
      expect(error, `attempt ${attempt}`).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(AggregateError);
      const message = (error as Error).message;
      expect(message).toContain(`DockerSandbox root ${path.resolve(root)} is not shared with the Docker runtime`);
      expect(message).toContain("missing at /workspace inside the container");
      expect(message).toContain("colima start --edit");
      expect(message).toContain("Docker Desktop: add it in Settings > Resources > File sharing");
      expect(daemon.containerPresent).toBe(false);
    }
    expect(subcommands(daemon)).not.toContain("start");
    expect(subcommands(daemon).filter((call) => call === "create")).toHaveLength(2);
    expect(await readdir(root)).toEqual([]);
  });

  it("reports a docker cp failure that is not a missing file with Docker's own message", async () => {
    const dir = await scratchDir("omega-docker-cp-error-");
    const docker = await standInDocker(dir);
    const root = await scratchDir("omega-docker-cp-error-root-");
    const daemon = fakeDaemon(docker, () => ({ exitCode: 1, stdout: "", stderr: "unknown shorthand flag: 'x'" }));
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: docker });

    await expect(sandbox.run({ command: "true" })).rejects.toThrow(
      `Could not check that the Docker runtime shares DockerSandbox root ${path.resolve(root)}: docker cp exited 1: unknown shorthand flag: 'x'`
    );
    expect(subcommands(daemon)).not.toContain("start");
    expect(daemon.containerPresent).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("does not probe a root the host user cannot write", async () => {
    const dir = await scratchDir("omega-docker-readonly-");
    const docker = await standInDocker(dir);
    const root = await scratchDir("omega-docker-readonly-root-");
    const daemon = fakeDaemon(docker, unsharedMount);
    await chmod(root, 0o555);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: docker });

    await expect(sandbox.run({ command: "true" })).resolves.toMatchObject({ exitCode: 0 });
    expect(subcommands(daemon)).not.toContain("cp");
  });
});
