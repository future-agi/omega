import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { commandOutputDirOf } from "@omega/core";
import type { TerminalBenchTask } from "./types.js";
import {
  createTerminalBenchDockerVerificationAttemptResourceNames,
  createTerminalBenchDockerWorkspacePlan,
  createTerminalBenchDockerWorkspaceSmokeTask,
  isContainerLostResult,
  TerminalBenchDockerExecSandbox,
  TerminalBenchDockerVerificationInconclusiveError,
  TerminalBenchDockerWorkspace,
  terminalBenchDockerVerificationAttemptCommandPlan,
  terminalBenchDockerWorkspaceBuildCommand,
  terminalBenchDockerWorkspaceDependencyStartCommand,
  terminalBenchDockerWorkspaceDisposeCommands,
  terminalBenchDockerWorkspaceExecCommand,
  terminalBenchDockerWorkspaceStartCommand,
  type TerminalBenchDockerVerificationAttemptPlan,
  type TerminalBenchDockerWorkspaceOptions,
  type TerminalBenchDockerWorkspacePlan
} from "./docker-workspace.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const testTempBase = path.join(repositoryRoot, ".omega", "experiments", "terminal-bench", "temp", `docker-workspace-tests-${process.pid}`);
const imageId = `sha256:${"a".repeat(64)}`;
const containerId = "b".repeat(64);
const lateContainerId = "c".repeat(64);
const foreignContainerId = "f".repeat(64);
const execFileAsync = promisify(execFile);
const dockerLiveRequested = process.env["OMEGA_TERMINAL_BENCH_DOCKER_LIVE"] === "1" ||
  process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1";

let dockerLiveAvailable = false;

beforeAll(async () => {
  await mkdir(testTempBase, { recursive: true });
  if (
    process.env["OMEGA_SANDBOX_SKIP_DOCKER"] === "1" ||
    !dockerLiveRequested
  ) {
    return;
  }
  try {
    await execFileAsync("docker", ["info"], { timeout: 5_000 });
    dockerLiveAvailable = true;
  } catch {
    dockerLiveAvailable = false;
  }
});

afterAll(async () => {
  await rm(testTempBase, { recursive: true, force: true });
});

describe("container-loss detection", () => {
  const result = (exitCode: number, stderr: string, stdout = "") => ({
    exitCode,
    stdout,
    stderr,
    timedOut: false
  });

  it("detects daemon container-gone errors", () => {
    expect(isContainerLostResult(result(1, "Error response from daemon: No such container: task"))).toBe(true);
    expect(isContainerLostResult(result(126, "Error response from daemon: Container abc is not running"))).toBe(true);
  });

  it("does not classify ordinary command failures as container loss", () => {
    expect(isContainerLostResult(result(1, "bash: command not found"))).toBe(false);
    expect(isContainerLostResult(result(0, "no such container", "no such container"))).toBe(false);
  });
});

describe("writing a file into a container that is gone", () => {
  it("reports what docker said when docker ends without reading the file", async () => {
    const root = await mkdtemp(path.join(testTempBase, "closed-pipe-"));
    try {
      const dockerExecutable = path.join(root, "docker");
      await writeFile(dockerExecutable, "#!/bin/sh\nexec 0<&-\necho 'No such container: gone' >&2\nexit 1\n", "utf8");
      await chmod(dockerExecutable, 0o755);
      const sandbox = new TerminalBenchDockerExecSandbox({ containerName: "gone", dockerExecutable, initialCwd: "/app" });

      await expect(sandbox.run({ command: "cat", stdin: "x".repeat(4 * 1024 * 1024) }))
        .resolves.toMatchObject({ exitCode: 1, stderr: expect.stringContaining("No such container: gone") });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("attached Docker executable selection", () => {
  it("uses the supplied executable for inspect, read-only discovery, and agent exec", async () => {
    await withFakeDocker({}, async (fake) => {
      const markerPath = path.join(fake.root, "selected-executable.log");
      const selectedExecutable = path.join(fake.root, "selected-docker");
      await writeFile(selectedExecutable, [
        "#!/bin/sh",
        `printf '%s\\n' \"$0\" >> ${JSON.stringify(markerPath)}`,
        `exec ${JSON.stringify(fake.dockerExecutable)} \"$@\"`
      ].join("\n"), "utf8");
      await chmod(selectedExecutable, 0o755);

      const sandbox = new TerminalBenchDockerExecSandbox({
        containerName: "attached-source",
        dockerExecutable: selectedExecutable,
        integrityPolicy: {
          forbiddenPathTokens: [],
          readOnlyPathTokens: [],
          readOnlyAssetPathTokens: []
        }
      });

      await expect(sandbox.run({ command: "pwd" })).resolves.toMatchObject({ exitCode: 0 });
      expect((await readFile(markerPath, "utf8")).trim().split("\n")).toEqual([
        selectedExecutable,
        selectedExecutable,
        selectedExecutable
      ]);
      expect(await fake.commands()).toEqual([
        ["inspect", "--format", "{{.Config.WorkingDir}}", "attached-source"],
        ["exec", "-i", "attached-source", "bash", "-lc", "root='/app'; if [ -d \"$root\" ]; then find \"$root\" -maxdepth 4 -type f -print; fi"],
        expect.arrayContaining(["exec", "-i", "attached-source", "bash", "-lc"])
      ]);
    });
  });

  it("rejects malformed or non-absolute Docker executable paths", () => {
    for (const dockerExecutable of ["", "docker", "relative/docker", " /usr/bin/docker", "/usr/bin/docker\n"]) {
      expect(() => new TerminalBenchDockerExecSandbox({
        containerName: "attached-source",
        dockerExecutable
      })).toThrow("Invalid Docker executable");
    }
  });

  it("defaults to docker on PATH", () => {
    expect(new TerminalBenchDockerExecSandbox({ containerName: "attached-source" }).dockerExecutable).toBe("docker");
  });

  it("has tools save over-budget output outside the graded workdir, at a path that resolves from any cwd", () => {
    const sandbox = new TerminalBenchDockerExecSandbox({ containerName: "attached-source", initialCwd: "/app" });
    expect(commandOutputDirOf(sandbox)).toBe("/tmp/omega-tool-output");
  });
});

describe("attached agent exec timeout semantics", () => {
  it.each([
    ["omitted", undefined],
    ["zero", 0]
  ] as const)("keeps an attached %s command timeout unbounded", async (label, timeoutMs) => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task(`attached-unbounded-${label}`);
      const releaseFile = path.join(task.taskDir, `release-${label}`);
      await fake.update({ execWaitFile: releaseFile });
      const sandbox = new TerminalBenchDockerExecSandbox({
        containerName: "attached-source",
        initialCwd: "/app"
      });

      await expectControlledAgentExecUnbounded(
        () => sandbox.run({
          command: "controlled-long-run",
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        }),
        releaseFile,
        300_001
      );
    });
  });

  it("retains an explicit positive attached command timeout", async () => {
    await withFakeDocker({ execDelayMs: 10_000 }, async () => {
      const sandbox = new TerminalBenchDockerExecSandbox({
        containerName: "attached-source",
        initialCwd: "/app"
      });
      await expect(sandbox.run({ command: "slow-command", timeoutMs: 50 }))
        .resolves.toMatchObject({ timedOut: true });
    });
  });

  it("passes caller cancellation into initial-CWD discovery and never starts exec", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("attached-cancel-initial-cwd");
      const readyFile = path.join(task.taskDir, "inspect-ready");
      const releaseFile = path.join(task.taskDir, "inspect-release");
      await fake.update({ inspectReadyFile: readyFile, inspectWaitFile: releaseFile });
      const sandbox = new TerminalBenchDockerExecSandbox({ containerName: "attached-source" });
      const controller = new AbortController();
      const cancellation = new Error("cancel initial cwd");
      const running = sandbox.run({ command: "must-not-run", signal: controller.signal });

      try {
        await waitForFile(readyFile);
        controller.abort(cancellation);
        const outcome = await Promise.race([
          running.then(
            () => ({ status: "resolved" as const }),
            (error: unknown) => ({ status: "rejected" as const, error })
          ),
          new Promise<{ readonly status: "deadline" }>((resolve) => {
            setTimeout(() => resolve({ status: "deadline" }), 1_000);
          })
        ]);
        expect(outcome).toEqual({ status: "rejected", error: cancellation });
        const commands = await fake.commands();
        expect(commands).toEqual([
          ["inspect", "--format", "{{.Config.WorkingDir}}", "attached-source"]
        ]);
        expect(commands.some((args) => args[0] === "exec")).toBe(false);
      } finally {
        await writeFile(releaseFile, "release\n", "utf8");
        await running.catch(() => undefined);
      }
    });
  });
});

describe("public-alpha executed verification boundary", () => {
  it("preserves abort precedence without invoking Docker", async () => {
    await withFakeDocker({}, async (fake) => {
      const controller = new AbortController();
      controller.abort(new Error("cancel verifier"));
      const sandbox = new TerminalBenchDockerExecSandbox({ containerName: "attached-source" });

      await expect(sandbox.beginExecutedVerificationAttempt({ signal: controller.signal }))
        .rejects.toThrow("cancel verifier");
      expect(await fake.commands()).toEqual([]);
    });
  });

  it.each([
    ["running attached source", false],
    ["paused attached source", true],
    ["attached source with declared services", true]
  ])("rejects every %s before inspect, pause, commit, or copy", async (_label, services) => {
    await withFakeDocker({}, async (fake) => {
      const sandbox = new TerminalBenchDockerExecSandbox({
        containerName: "attached-source",
        verificationRequiresSourceServices: services
      });

      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toMatchObject({
        name: "TerminalBenchDockerVerificationInconclusiveError",
        reason: "source-container-verification-unsupported"
      } satisfies Partial<TerminalBenchDockerVerificationInconclusiveError>);
      expect(await fake.commands()).toEqual([]);
    });
  });

  it("rejects managed source verification without adding a Docker command", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("managed-source");
      const workspace = await createDirectWorkspace(task, { containerName: "managed-source" });
      const before = await fake.commands();

      await expect(workspace.beginExecutedVerificationAttempt()).rejects.toMatchObject({
        reason: "source-container-verification-unsupported"
      });
      expect(await fake.commands()).toEqual(before);
      await workspace.dispose();
    });
  });

  it("disables the legacy verifier command planner with a typed result", () => {
    expect(() => terminalBenchDockerVerificationAttemptCommandPlan(verificationPlan()))
      .toThrowError(expect.objectContaining({ reason: "source-container-verification-unsupported" }));
  });
});

describe("public-alpha workspace boundary", () => {
  it("returns typed inconclusive for explicit, inferred, missing, malformed, and hostile Compose before Docker", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("compose-unsupported");
      const missingCompose = path.join(task.taskDir, "missing-compose.yaml");
      const malformedCompose = path.join(task.taskDir, "malformed-compose.yaml");
      await writeFile(malformedCompose, "services: [\n", "utf8");
      const inferredTask: TerminalBenchTask = {
        ...task,
        paths: { ...task.paths, dockerCompose: malformedCompose }
      };
      const cases = [
        { task, options: { compose: true } },
        { task, options: { compose: true, composeFile: missingCompose } },
        { task, options: { compose: true, composeFile: malformedCompose } },
        { task: inferredTask, options: {} },
        { task, options: { composeFile: malformedCompose, image: "alpine:3.20" } },
        { task, options: { compose: true, composeProject: "--privileged", composeService: "--privileged" } },
        { task, options: { compose: true, composeDependencyServices: ["--privileged"] } }
      ] satisfies readonly Array<{
        readonly task: TerminalBenchTask;
        readonly options: TerminalBenchDockerWorkspaceOptions;
      }>;

      for (const candidate of cases) {
        await expect(TerminalBenchDockerWorkspace.create(candidate.task, candidate.options)).rejects.toMatchObject({
          name: "TerminalBenchDockerVerificationInconclusiveError",
          reason: "workspace-shape-unsupported"
        });
        await expect(createTerminalBenchDockerWorkspacePlan(candidate.task, candidate.options)).rejects.toMatchObject({
          name: "TerminalBenchDockerVerificationInconclusiveError",
          reason: "workspace-shape-unsupported"
        });
      }
      expect(await fake.commands()).toEqual([]);
    });
  });

  it("returns typed inconclusive for every source-build shape before Docker", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("source-build-unsupported");
      const dockerfile = path.join(task.taskDir, "Dockerfile");
      const taskWithDockerfile: TerminalBenchTask = {
        ...task,
        paths: { ...task.paths, dockerfile }
      };
      const cases = [
        { task: taskWithDockerfile, options: {} },
        { task, options: { build: true } },
        { task, options: { image: "alpine:3.20", build: true } },
        { task, options: { image: "alpine:3.20", dockerfile } }
      ] satisfies readonly Array<{
        readonly task: TerminalBenchTask;
        readonly options: TerminalBenchDockerWorkspaceOptions;
      }>;

      for (const candidate of cases) {
        await expect(TerminalBenchDockerWorkspace.create(candidate.task, candidate.options)).rejects.toMatchObject({
          name: "TerminalBenchDockerVerificationInconclusiveError",
          reason: "workspace-shape-unsupported"
        });
        await expect(createTerminalBenchDockerWorkspacePlan(candidate.task, candidate.options)).rejects.toMatchObject({
          name: "TerminalBenchDockerVerificationInconclusiveError",
          reason: "workspace-shape-unsupported"
        });
      }
      expect(await fake.commands()).toEqual([]);
    });
  });

  it.each([
    ["implicit image", {}],
    ["image build", { image: "alpine:3.20", build: true }],
    ["egress network", { image: "alpine:3.20", build: false, network: "egress" }],
    ["full network", { image: "alpine:3.20", build: false, network: "full" }],
    ["image removal", { image: "alpine:3.20", build: false, removeImageOnDispose: true }],
    ["noncanonical workdir", { image: "alpine:3.20", build: false, containerWorkdir: "/workspace" }]
  ] satisfies readonly [string, TerminalBenchDockerWorkspaceOptions][])(
    "rejects unsupported %s before Docker",
    async (_label, options) => {
      await withFakeDocker({}, async (fake) => {
        const task = await fake.task(`unsupported-${randomUUID()}`);
        await expect(TerminalBenchDockerWorkspace.create(task, options))
          .rejects.toMatchObject({ reason: "workspace-shape-unsupported" });
        expect(await fake.commands()).toEqual([]);
      });
    }
  );

  it.each([
    ["image", { image: "--privileged", build: false }],
    ["imageTag", { imageTag: "--privileged", build: false }],
    ["containerName", { image: "alpine:3.20", build: false, containerName: "--privileged" }],
    ["empty image", { image: "", build: false }],
    ["control image", { image: "alpine\n--privileged", build: false }]
  ] satisfies readonly [string, TerminalBenchDockerWorkspaceOptions][])(
    "validates option-like %s identifiers before Docker",
    async (_label, options) => {
      await withFakeDocker({}, async (fake) => {
        const task = await fake.task("identifier-rejection");
        await expect(TerminalBenchDockerWorkspace.create(task, options)).rejects.toThrow("option-like");
        expect(await fake.commands()).toEqual([]);
      });
    }
  );

  it.each([
    "sourceContainerName",
    "sourceContainerId",
    "attemptContainerName",
    "attemptImage",
    "snapshotImage",
    "snapshotContainerName",
    "ownershipToken"
  ] as const)("validates verifier %s identifiers before returning unsupported", (field) => {
    expect(() => terminalBenchDockerVerificationAttemptCommandPlan({
      ...verificationPlan(),
      [field]: "--privileged"
    })).toThrow("option-like");
  });
});

describe("direct immutable-ID workspace", () => {
  it("uses five startup commands, no host payload, no mounts, and exact-ID cleanup", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("safe-direct");
      const workspace = await createDirectWorkspace(task, { containerName: "safe-direct" });
      const startup = await fake.commands();

      expect(startup).toHaveLength(5);
      expect(startup.map((args) => args.slice(0, 2))).toEqual([
        ["image", "inspect"],
        ["container", "inspect"],
        ["create", "--name"],
        ["container", "inspect"],
        ["start", containerId]
      ]);
      const create = startup[2]!;
      expect(create).toContain(imageId);
      expect(create).toContain("none");
      expect(create).not.toContain("-v");
      expect(create).not.toContain("--mount");
      expect(create).not.toContain("--privileged");
      expect(create).not.toContain("--device");
      expect(create).not.toContain("--cap-add");
      expect(create).not.toContain("--security-opt");
      expect(startup.flat().join(" ")).not.toContain(task.taskDir);

      expect(startup.some((args) => args[0] === "cp")).toBe(false);

      await expect(workspace.run({ command: "printf", args: ["ok"] })).resolves.toMatchObject({ exitCode: 0 });
      await workspace.dispose();

      const commands = await fake.commands();
      expect(commands).toHaveLength(8);
      expect(commands[5]).toContain(containerId);
      expect(commands[6]).toEqual(["rm", "-f", containerId]);
      expect(commands[7]).toEqual(["container", "inspect", "--format", "{{json .Id}}", containerId]);
      expect(commands.flat()).not.toContain("rmi");
      expect(commands.flat()).not.toContain("volume");
      expect(commands.flat()).not.toContain("network");
      expect((await fake.state()).containers).toEqual([]);
    });
  });

  it("fails typed-inconclusive on image Config.Volumes before create", async () => {
    await withFakeDocker({ imageVolumes: { "/data": {} } }, async (fake) => {
      const task = await fake.task("image-volume");
      await expect(createDirectWorkspace(task, { containerName: "image-volume" }))
        .rejects.toMatchObject({ reason: "image-declares-volumes" });
      const commands = await fake.commands();
      expect(commands).toHaveLength(1);
      expect(commands[0]?.slice(0, 2)).toEqual(["image", "inspect"]);
      expect(commands.flat()).not.toContain("create");
      expect(commands.flat()).not.toContain("volume");
    });
  });

  it.each([
    ["privileged", { hostConfigPatch: { Privileged: true } }],
    ["host bind", { hostConfigPatch: { Binds: ["/:/host:rw"] } }],
    ["bind propagation", { hostConfigPatch: { Mounts: [{ Type: "bind", Source: "/", Target: "/host", BindOptions: { Propagation: "rshared" } }] } }],
    ["device", { hostConfigPatch: { Devices: [{ PathOnHost: "/dev/sda" }] } }],
    ["device request", { hostConfigPatch: { DeviceRequests: [{ Driver: "nvidia" }] } }],
    ["capability", { hostConfigPatch: { CapAdd: ["SYS_ADMIN"] } }],
    ["PID sharing", { hostConfigPatch: { PidMode: "host" } }],
    ["IPC sharing", { hostConfigPatch: { IpcMode: "host" } }],
    ["network sharing", { hostConfigPatch: { NetworkMode: `container:${foreignContainerId}` } }],
    ["security override", { hostConfigPatch: { SecurityOpt: ["seccomp=unconfined"] } }],
    ["volumes-from", { hostConfigPatch: { VolumesFrom: ["foreign:rw"] } }],
    ["custom runtime", { hostConfigPatch: { Runtime: "kata" } }],
    ["Docker socket mount", { mounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }] }],
    ["container volume", { containerVolumes: { "/secret": {} } }]
  ] satisfies readonly [string, FakeDockerConfig][])(
    "rejects inspected %s before start and removes only the captured ID",
    async (_label, config) => {
      await withFakeDocker(config, async (fake) => {
        const task = await fake.task(`unsafe-${randomUUID()}`);
        await expect(createDirectWorkspace(task, { containerName: "unsafe-direct" })).rejects.toThrow();
        const commands = await fake.commands();
        expect(commands.some((args) => args[0] === "start")).toBe(false);
        expect(commands.some((args) => args[0] === "cp")).toBe(false);
        expect(commands).toContainEqual(["rm", "-f", containerId]);
        expect((await fake.state()).containers).toEqual([]);
      });
    }
  );

  it("keeps solution and hidden-grader canaries private while the pristine harness still grades", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("private-grader");
      const privateFiles = [
        ["solution.sh", "PRIVATE_SOLUTION_CANARY\n"],
        [path.join("solution", "answer.txt"), "PRIVATE_SOLUTION_DIR_CANARY\n"],
        [path.join("tests", "hidden.txt"), "PRIVATE_HIDDEN_TEST_CANARY\n"],
        ["task.yaml", "instruction: PRIVATE_TASK_METADATA_CANARY\n"],
        ["run-tests.sh", [
          "#!/bin/sh",
          "set -eu",
          "test \"$(cat solution.sh)\" = PRIVATE_SOLUTION_CANARY",
          "test \"$(cat tests/hidden.txt)\" = PRIVATE_HIDDEN_TEST_CANARY",
          "printf grade-ok"
        ].join("\n") + "\n"]
      ] as const;
      for (const [relative, content] of privateFiles) {
        const target = path.join(task.taskDir, relative);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
      }
      const privatePaths = privateFiles.map(([relative]) => relative);
      const pristineHash = await hashFiles(task.taskDir, privatePaths);

      const workspace = await createDirectWorkspace(task, { containerName: "private-grader" });
      const findResult = await workspace.run({
        command: "find",
        args: ["/app", "-maxdepth", "4", "-type", "f"]
      });
      expect(findResult.stdout).not.toMatch(/PRIVATE_|solution|run-tests|hidden|task\.yaml/);
      const catResult = await workspace.run({ command: "cat", args: ["/app/solution.sh"] });
      expect(catResult.exitCode).not.toBe(0);
      expect(`${catResult.stdout}${catResult.stderr}`).not.toContain("PRIVATE_SOLUTION_CANARY");
      const commands = await fake.commands();
      expect(commands.some((args) => args[0] === "cp")).toBe(false);
      expect(commands.flat().join(" ")).not.toContain(task.taskDir);
      await workspace.dispose();

      const grade = await execFileAsync("sh", [path.join(task.taskDir, "run-tests.sh")], {
        cwd: task.taskDir,
        timeout: 5_000
      });
      expect(grade.stdout).toBe("grade-ok");
      expect(await hashFiles(task.taskDir, privatePaths)).toBe(pristineHash);
    });
  });

  it("never removes a caller-named foreign collision", async () => {
    await withFakeDocker({
      initialContainers: [{
        id: foreignContainerId,
        name: "caller-container",
        labels: { owner: "caller" }
      }]
    }, async (fake) => {
      const task = await fake.task("foreign-collision");
      await expect(createDirectWorkspace(task, { containerName: "caller-container" }))
        .rejects.toThrow("refusing to replace existing Docker container");
      const commands = await fake.commands();
      expect(commands.some((args) => args[0] === "rm")).toBe(false);
      expect((await fake.state()).containers).toEqual([
        expect.objectContaining({ id: foreignContainerId, name: "caller-container" })
      ]);
    });
  });

  it("deletes by captured ID while a foreign name replacement survives", async () => {
    await withFakeDocker({ replaceNameBeforeRm: true }, async (fake) => {
      const task = await fake.task("replacement-race");
      const workspace = await createDirectWorkspace(task, { containerName: "replacement-race" });
      await workspace.dispose();

      expect(await fake.commands()).toContainEqual(["rm", "-f", containerId]);
      expect((await fake.state()).containers).toEqual([
        expect.objectContaining({ id: foreignContainerId, name: "replacement-race" })
      ]);
    });
  });

  it("retries dispose after a rejected cleanup promise and keeps operations revoked", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("cleanup-retry");
      const workspace = await createDirectWorkspace(task, {
        containerName: "cleanup-retry",
        // Cleanup failure is injected below; process launch speed is not part of this assertion.
        startupTimeoutMs: 0
      });
      await fake.update({
        rmAlwaysFail: true,
        containerIdInspectionOverride: foreignContainerId
      });
      const cleanupCommandOffset = (await fake.commands()).length;

      const first = workspace.dispose();
      const concurrent = workspace.dispose();
      expect(first).toBe(concurrent);
      await expect(first).rejects.toThrow(
        `Docker container identity changed while disposing ${containerId}`
      );
      await expect(workspace.run({ command: "true" })).rejects.toThrow("disposed");
      const failedCleanupCommands = (await fake.commands()).slice(cleanupCommandOffset);
      expect(failedCleanupCommands).toEqual([
        ["rm", "-f", containerId],
        ["container", "inspect", "--format", "{{json .Id}}", containerId]
      ]);
      expect((await fake.state()).containers).toEqual([
        expect.objectContaining({ id: containerId, name: "cleanup-retry" })
      ]);

      await fake.update({
        rmAlwaysFail: false,
        containerIdInspectionOverride: undefined
      });
      await expect(workspace.dispose()).resolves.toBeUndefined();
      const afterSuccess = (await fake.commands()).length;
      await expect(workspace.dispose()).resolves.toBeUndefined();
      expect((await fake.commands()).length).toBe(afterSuccess);
      expect((await fake.state()).containers).toEqual([]);
    });
  });

  it.each([
    ["omitted", undefined],
    ["zero", 0]
  ] as const)("keeps a %s run timeout unbounded beyond the former 60-second adapter cap", async (_label, timeoutMs) => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task(`unbounded-run-${_label}`);
      const releaseFile = path.join(task.taskDir, `release-${_label}`);
      const workspace = await createDirectWorkspace(task, { containerName: `unbounded-run-${_label}` });
      await fake.update({ execWaitFile: releaseFile });
      try {
        await expectControlledAgentExecUnbounded(
          () => workspace.run({
            command: "controlled-long-run",
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          }),
          releaseFile,
          60_001
        );
      } finally {
        await workspace.dispose();
      }
    });
  });

  it("retains an explicit positive ordinary-mode run timeout", async () => {
    await withFakeDocker({ execDelayMs: 10_000 }, async (fake) => {
      const task = await fake.task("bounded-run");
      const workspace = await createDirectWorkspace(task, { containerName: "bounded-run" });
      const result = await workspace.run({ command: "slow-command", timeoutMs: 50 });

      expect(result).toMatchObject({ timedOut: true });
      await workspace.dispose();
      expect(await fake.commands()).toContainEqual(["rm", "-f", containerId]);
      expect((await fake.state()).containers).toEqual([]);
    });
  });

  it("cancels a running command before exact-ID disposal and rejects later runs", async () => {
    await withFakeDocker({ execDelayMs: 150 }, async (fake) => {
      const task = await fake.task("run-dispose");
      const workspace = await createDirectWorkspace(task, { containerName: "run-dispose" });
      let runSettled = false;
      const running = workspace.run({ command: "sleep", args: ["1"] }).finally(() => {
        runSettled = true;
      });
      await waitForCommand(fake, (args) => args[0] === "exec");
      const disposing = workspace.dispose();

      await disposing;
      expect(runSettled).toBe(true);
      await expect(running).resolves.toMatchObject({ cancelled: true, timedOut: false });
      await expect(workspace.run({ command: "true" })).rejects.toThrow("disposed");
      expect(await fake.commands()).toContainEqual(["rm", "-f", containerId]);
    });
  });

  it.each([
    ["omitted", undefined],
    ["zero", 0]
  ] as const)("bounds disposal of a hung %s-timeout command and retains exact-ID retry ownership", async (label, timeoutMs) => {
    await withFakeDocker({ execIgnoreSigterm: true }, async (fake) => {
      const task = await fake.task(`hung-dispose-${label}`);
      const releaseFile = path.join(task.taskDir, `release-dispose-${label}`);
      const readyFile = path.join(task.taskDir, `ready-dispose-${label}`);
      const workspace = await createDirectWorkspace(task, {
        containerName: `hung-dispose-${label}`,
        startupTimeoutMs: 750
      });
      await fake.update({ execWaitFile: releaseFile, execReadyFile: readyFile });
      let running: ReturnType<TerminalBenchDockerWorkspace["run"]> | undefined;
      let disposing: Promise<void> | undefined;

      try {
        running = workspace.run({
          command: "hung-agent-command",
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        });
        await waitForCommand(fake, (args) => args[0] === "exec");
        await waitForFile(readyFile);
        const cleanupOffset = (await fake.commands()).length;
        disposing = workspace.dispose();
        void disposing.catch(() => undefined);

        await waitForCommand(fake, (args) => (
          args[0] === "rm" && args[1] === "-f" && args[2] === containerId
        ));
        const firstCleanup = (await fake.commands()).slice(cleanupOffset);
        expect(firstCleanup).toContainEqual(["rm", "-f", containerId]);
        expect(firstCleanup.some((args) => args[0] === "rm" && args[2] === `hung-dispose-${label}`)).toBe(false);
        expect(firstCleanup.flat()).not.toContain("-v");

        await writeFile(releaseFile, "release\n", "utf8");
        await expect(running).resolves.toMatchObject({ cancelled: true, timedOut: false });
        await expect(disposing).rejects.toThrow(
          `active Docker agent operations did not drain for hung-dispose-${label} within 750ms`
        );
        expect((await fake.state()).containers).toEqual([]);

        const retryOffset = (await fake.commands()).length;
        await expect(workspace.dispose()).resolves.toBeUndefined();
        const retryCleanup = (await fake.commands()).slice(retryOffset);
        expect(retryCleanup).toContainEqual(["rm", "-f", containerId]);
        expect(retryCleanup).toContainEqual(["container", "inspect", "--format", "{{json .Id}}", containerId]);
        expect(retryCleanup.some((args) => args.includes(`hung-dispose-${label}`))).toBe(false);
      } finally {
        await writeFile(releaseFile, "release\n", "utf8");
        await running?.catch(() => undefined);
        await disposing?.catch(() => undefined);
        await workspace.dispose().catch(() => undefined);
      }
    });
  });
});

describe("direct timeout and cancellation cleanup", () => {
  it("normalizes startupTimeoutMs zero to a bounded lifecycle deadline", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("bounded-zero-startup");
      const releaseFile = path.join(task.taskDir, "release-start");
      await fake.update({ startWaitFile: releaseFile });
      let created: TerminalBenchDockerWorkspace | undefined;
      let creating: Promise<TerminalBenchDockerWorkspace> | undefined;

      vi.useFakeTimers();
      try {
        creating = createDirectWorkspace(task, {
          containerName: "bounded-zero-startup",
          startupTimeoutMs: 0
        }).then((workspace) => {
          created = workspace;
          return workspace;
        });
        void creating.catch(() => undefined);

        let startObserved = false;
        for (let attempt = 0; attempt < 100 && !startObserved; attempt += 1) {
          await execFileAsync(process.execPath, ["-e", ""]);
          startObserved = (await fake.commands()).some((args) => args[0] === "start");
        }
        expect(startObserved).toBe(true);
        expect(vi.getTimerCount()).toBeGreaterThan(0);

        await vi.advanceTimersByTimeAsync(60_001);
        await vi.advanceTimersByTimeAsync(2_001);
        vi.useRealTimers();
        await expect(creating).rejects.toThrow("Docker start timed out");
        expect(await fake.commands()).toContainEqual(["rm", "-f", containerId]);
      } finally {
        await writeFile(releaseFile, "release\n", "utf8");
        vi.useRealTimers();
        await creating?.catch(() => undefined);
        await created?.dispose();
      }
      expect((await fake.state()).containers).toEqual([]);
    });
  });

  it("reaps a container that appears after an ambiguous create timeout", async () => {
    await withFakeDocker({ ambiguousCreate: "late", lateCreateDelayMs: 120 }, async (fake) => {
      const task = await fake.task("late-create");
      // The create must reach the daemon before the client gives up on it. A loaded runner can
      // take longer than this 60ms lifecycle limit just to start the fake docker process, and a
      // create killed before it reached the daemon leaves nothing to reap. Keep the exact limit,
      // but fire it only once the daemon holds the create, then let the reaper run on real time.
      let creating: Promise<TerminalBenchDockerWorkspace> | undefined;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        creating = createDirectWorkspace(task, {
          containerName: "late-create",
          startupTimeoutMs: 60
        });
        void creating.catch(() => undefined);

        let accepted = false;
        for (let attempt = 0; attempt < 200 && !accepted; attempt += 1) {
          await execFileAsync(process.execPath, ["-e", ""]);
          accepted = ((await fake.state()).pendingCreates ?? []).length > 0;
        }
        expect(accepted).toBe(true);
        // Nothing exists yet when the create times out: the container appears only later.
        expect((await fake.state()).containers).toEqual([]);
        // Synchronous, so the create's timeout fires and real timers are back before any I/O
        // callback can start the reaper on the fake clock.
        vi.advanceTimersByTime(61);
      } finally {
        vi.useRealTimers();
      }
      await expect(creating).rejects.toThrow("timed out");

      expect(await fake.commands()).toContainEqual(["rm", "-f", lateContainerId]);
      const reaperInspections = (await fake.commands()).filter((args) => (
        args[0] === "container" && args[1] === "inspect" && args[3]?.includes("Config.Labels")
      ));
      expect(reaperInspections.length).toBeGreaterThanOrEqual(1);
      expect(reaperInspections.length).toBeLessThanOrEqual(12);
      expect((await fake.state()).containers).toEqual([]);
    });
  });

  it("does not claim clean when an ambiguous create stays absent for a finite window", async () => {
    await withFakeDocker({ ambiguousCreate: "absent" }, async (fake) => {
      const task = await fake.task("ambiguous-absent");
      await expect(createDirectWorkspace(task, {
        containerName: "ambiguous-absent",
        startupTimeoutMs: 40
      })).rejects.toThrow("after at most 12 inspections");
      expect((await fake.state()).containers).toEqual([]);
      const commands = await fake.commands();
      expect(commands.some((args) => args[0] === "rm")).toBe(false);
      const reaperInspections = commands.filter((args) => (
        args[0] === "container" && args[1] === "inspect" && args[3]?.includes("Config.Labels")
      ));
      expect(reaperInspections.length).toBeGreaterThan(1);
      expect(reaperInspections.length).toBeLessThanOrEqual(12);
    });
  });

  it("cleans the captured ID after a start timeout", async () => {
    // Real process startup can exceed 50ms under suite load. Keep that exact lifecycle limit,
    // but advance it only after the intended start stage has actually been reached.
    await withFakeDocker({ createDelayMs: 200 }, async (fake) => {
      const task = await fake.task("timeout-start");
      const releaseFile = path.join(task.taskDir, "release-start");
      await fake.update({ startWaitFile: releaseFile });
      let created: TerminalBenchDockerWorkspace | undefined;
      let creating: Promise<TerminalBenchDockerWorkspace> | undefined;

      vi.useFakeTimers();
      try {
        creating = createDirectWorkspace(task, {
          containerName: "timeout-start",
          startupTimeoutMs: 50
        }).then(workspace => { created = workspace; return workspace; });
        void creating.catch(() => undefined);

        let startObserved = false;
        for (let attempt = 0; attempt < 100 && !startObserved; attempt += 1) {
          await execFileAsync(process.execPath, ["-e", ""]);
          startObserved = (await fake.commands()).some(args => args[0] === "start" && args[1] === containerId);
        }
        expect(startObserved).toBe(true);
        expect(await fake.commands()).not.toContainEqual(["rm", "-f", containerId]);

        await vi.advanceTimersByTimeAsync(51);
        await expect(creating).rejects.toThrow("Docker start timed out");
        expect(await fake.commands()).toContainEqual(["rm", "-f", containerId]);
      } finally {
        await writeFile(releaseFile, "release\n", "utf8");
        vi.useRealTimers();
        await creating?.catch(() => undefined);
        await created?.dispose();
      }
      expect((await fake.state()).containers).toEqual([]);
    });
  });

  it("retains a failed start ID and automatically reaps it before a later retry", async () => {
    await withFakeDocker({
      startAlwaysFail: true,
      rmAlwaysFail: true,
      containerIdInspectionOverride: foreignContainerId
    }, async (fake) => {
      const task = await fake.task("failed-start-recovery");
      const options = { containerName: "failed-start-recovery", startupTimeoutMs: 0 } as const;

      await expect(createDirectWorkspace(task, options)).rejects.toThrow(/injected start failure[\s\S]*workspace cleanup/);
      expect((await fake.state()).containers).toEqual([
        expect.objectContaining({ id: containerId, name: options.containerName })
      ]);

      await fake.update({
        startAlwaysFail: false,
        rmAlwaysFail: false,
        containerIdInspectionOverride: undefined
      });
      const retryOffset = (await fake.commands()).length;
      const workspace = await createDirectWorkspace(task, options);
      const retryCommands = (await fake.commands()).slice(retryOffset);
      const recoveryInspectionIndex = retryCommands.findIndex((args) => (
        args[0] === "container" && args[1] === "inspect" &&
        args[3]?.includes("Config.Labels") && args[4] === containerId
      ));
      const recoveryRemoveIndex = retryCommands.findIndex((args) => (
        args[0] === "rm" && args[1] === "-f" && args[2] === containerId
      ));
      const nextCreateIndex = retryCommands.findIndex((args) => args[0] === "create");
      expect(recoveryInspectionIndex).toBe(0);
      expect(recoveryRemoveIndex).toBeGreaterThan(recoveryInspectionIndex);
      expect(nextCreateIndex).toBeGreaterThan(recoveryRemoveIndex);
      expect(retryCommands.some((args) => args[0] === "rm" && args[2] === options.containerName)).toBe(false);

      await workspace.dispose();
      expect((await fake.state()).containers).toEqual([]);
    });
  });

  it("reaps only the retained ID when its old name is replaced before retry", async () => {
    await withFakeDocker({
      startAlwaysFail: true,
      rmAlwaysFail: true,
      replaceNameBeforeRm: true,
      containerIdInspectionOverride: foreignContainerId
    }, async (fake) => {
      const task = await fake.task("failed-start-name-replacement");
      const options = { containerName: "failed-start-name-replacement", startupTimeoutMs: 0 } as const;

      await expect(createDirectWorkspace(task, options)).rejects.toThrow("workspace cleanup");
      expect((await fake.state()).containers).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: containerId, name: `detached-${containerId}` }),
        expect.objectContaining({ id: foreignContainerId, name: options.containerName })
      ]));

      await fake.update({
        startAlwaysFail: false,
        rmAlwaysFail: false,
        containerIdInspectionOverride: undefined
      });
      const retryOffset = (await fake.commands()).length;
      await expect(createDirectWorkspace(task, options)).rejects.toThrow(
        `refusing to replace existing Docker container ${options.containerName} (${foreignContainerId})`
      );
      const retryCommands = (await fake.commands()).slice(retryOffset);
      expect(retryCommands).toContainEqual(["rm", "-f", containerId]);
      expect(retryCommands.some((args) => args[0] === "rm" && args[2] === foreignContainerId)).toBe(false);
      expect(retryCommands.some((args) => args[0] === "rm" && args[2] === options.containerName)).toBe(false);
      expect(retryCommands.some((args) => args[0] === "create")).toBe(false);
      expect((await fake.state()).containers).toEqual([
        expect.objectContaining({ id: foreignContainerId, name: options.containerName })
      ]);
    });
  });

  it("cleans by captured ID after an active run is cancelled", async () => {
    await withFakeDocker({ execDelayMs: 2_000 }, async (fake) => {
      const task = await fake.task("cancel-run");
      const workspace = await createDirectWorkspace(task, { containerName: "cancel-run" });
      const controller = new AbortController();
      const running = workspace.run({ command: "sleep", args: ["10"], signal: controller.signal });
      await waitForCommand(fake, (args) => args[0] === "exec");
      controller.abort();
      await expect(running).resolves.toMatchObject({ cancelled: true });
      await workspace.dispose();
      expect(await fake.commands()).toContainEqual(["rm", "-f", containerId]);
      expect((await fake.state()).containers).toEqual([]);
    });
  });
});

describe("selected Terminal-Bench direct-image shapes", () => {
  const selectedTaskIds = [
    "headless-terminal",
    "build-linux-kernel-qemu",
    "configure-git-webserver",
    "crack-7z-hash",
    "fix-git",
    "git-multibranch",
    "openssl-self-signed-cert",
    "pytorch-model-cli",
    "sqlite-with-gcov",
    "vim-terminal"
  ] as const;

  it.each(selectedTaskIds)("supports selected prebuilt-image task %s without residue", async (taskId) => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task(taskId);
      const workspace = await createDirectWorkspace(task, { containerName: `selected-${taskId}` });
      await workspace.dispose();
      const commands = await fake.commands();
      expect(commands.some((args) => args[0] === "create")).toBe(true);
      expect(commands).toContainEqual(["rm", "-f", containerId]);
      expect(commands.flat()).not.toContain("-v");
      expect(commands.flat()).not.toContain("rmi");
      expect((await fake.state()).containers).toEqual([]);
    });
  });
});

describe("legacy planner quarantine", () => {
  it("cannot emit build-context, mutable-image, mutable-name, Compose, or exec commands", async () => {
    await withFakeDocker({}, async (fake) => {
      const task = await fake.task("plan-direct");
      await expect(createTerminalBenchDockerWorkspacePlan(task, {
        image: "alpine:3.20",
        containerName: "plan-direct"
      })).rejects.toMatchObject({ reason: "workspace-shape-unsupported" });

      const plan: TerminalBenchDockerWorkspacePlan = {
        mode: "container",
        taskId: task.id,
        ownershipToken: randomUUID(),
        containerName: "mutable-container-name",
        containerWorkdir: "/app",
        network: "none",
        build: true,
        removeImageOnDispose: false,
        image: "mutable-image:latest",
        dockerfile: path.join(task.taskDir, "Dockerfile"),
        buildContext: task.taskDir,
        composeWaitForDependencies: false
      };
      const unsafePlanners = [
        () => terminalBenchDockerWorkspaceBuildCommand(plan),
        () => terminalBenchDockerWorkspaceDependencyStartCommand(plan),
        () => terminalBenchDockerWorkspaceStartCommand(plan, task.taskDir),
        () => terminalBenchDockerWorkspaceExecCommand(plan, { command: "pwd" })
      ];
      for (const planner of unsafePlanners) {
        expect(planner).toThrowError(expect.objectContaining({
          name: "TerminalBenchDockerVerificationInconclusiveError",
          reason: "workspace-shape-unsupported"
        }));
      }
      expect(terminalBenchDockerWorkspaceDisposeCommands(plan)).toEqual([]);
      expect(await fake.commands()).toEqual([]);
    });
  });

  it("generates collision-resistant legacy verifier names without enabling cloning", () => {
    const first = createTerminalBenchDockerVerificationAttemptResourceNames("source", "/app");
    const second = createTerminalBenchDockerVerificationAttemptResourceNames("source", "/app");
    expect(first.attemptContainerName).not.toBe(second.attemptContainerName);
    expect(first.attemptImage).not.toBe(second.attemptImage);
  });

  it("keeps smoke fixtures under the caller-provided ignored test root", async () => {
    const root = await mkdtemp(path.join(testTempBase, "smoke-"));
    try {
      const fixture = await createTerminalBenchDockerWorkspaceSmokeTask({ baseDir: root, image: "alpine:3.20" });
      expect(fixture.taskDir.startsWith(root)).toBe(true);
      expect(await readdir(fixture.taskDir)).toContain("task.yaml");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("direct immutable-ID workspace (opt-in live)", () => {
  it.runIf(dockerLiveRequested)(
    "keeps container, image, volume, and network counts unchanged after the supported path",
    async () => {
      if (!dockerLiveAvailable) {
        throw new Error("Docker live coverage was requested but docker info failed");
      }
      await execFileAsync("docker", ["pull", "alpine:3.20"], { timeout: 120_000 });
      const baseline = await liveDockerResidue();
      const taskRoot = await mkdtemp(path.join(testTempBase, "live-task-"));
      const task = await createTask(taskRoot, "live-direct");
      await mkdir(path.join(taskRoot, "tests"), { recursive: true });
      await writeFile(path.join(taskRoot, "solution.sh"), "LIVE_PRIVATE_SOLUTION_CANARY\n", "utf8");
      await writeFile(path.join(taskRoot, "tests", "hidden.txt"), "LIVE_PRIVATE_TEST_CANARY\n", "utf8");
      await writeFile(path.join(taskRoot, "run-tests.sh"), [
        "#!/bin/sh",
        "set -eu",
        "test \"$(cat solution.sh)\" = LIVE_PRIVATE_SOLUTION_CANARY",
        "test \"$(cat tests/hidden.txt)\" = LIVE_PRIVATE_TEST_CANARY",
        "printf live-grade-ok"
      ].join("\n") + "\n", "utf8");
      const privatePaths = ["solution.sh", path.join("tests", "hidden.txt"), "run-tests.sh"];
      const pristineHash = await hashFiles(taskRoot, privatePaths);
      const containerName = `omega-live-direct-${randomUUID()}`;
      let workspace: TerminalBenchDockerWorkspace | undefined;
      try {
        workspace = await TerminalBenchDockerWorkspace.create(task, {
          image: "alpine:3.20",
          build: false,
          network: "none",
          containerName,
          startupTimeoutMs: 30_000
        });
        const { stdout } = await execFileAsync("docker", ["container", "inspect", containerName], { timeout: 10_000 });
        const inspected = JSON.parse(stdout) as Array<{
          Mounts: unknown[];
          Config: { Volumes?: unknown };
          HostConfig: {
            NetworkMode: string;
            Privileged: boolean;
            Binds?: unknown;
            Devices?: unknown[];
            CapAdd?: unknown;
            SecurityOpt?: unknown;
            PidMode?: string;
          };
        }>;
        expect(inspected[0]?.Mounts).toEqual([]);
        expect(inspected[0]?.Config.Volumes ?? null).toBeNull();
        expect(inspected[0]?.HostConfig).toMatchObject({
          NetworkMode: "none",
          Privileged: false,
          Binds: null,
          Devices: [],
          CapAdd: null,
          SecurityOpt: null,
          PidMode: ""
        });
        const egress = await workspace.run({
          command: "wget",
          args: ["-qO-", "-T", "2", "https://example.com"],
          timeoutMs: 5_000
        });
        if (egress.exitCode === 0) {
          expect(egress.timedOut).toBe(true);
        }
        const visibleFiles = await workspace.run({
          command: "find",
          args: ["/app", "-maxdepth", "4", "-type", "f", "-print"]
        });
        expect(visibleFiles.stdout).not.toMatch(/LIVE_PRIVATE|solution|run-tests|hidden|answer\.txt/);
        const privateRead = await workspace.run({ command: "cat", args: ["/app/solution.sh"] });
        expect(privateRead.exitCode).not.toBe(0);
        expect(`${privateRead.stdout}${privateRead.stderr}`).not.toContain("LIVE_PRIVATE_SOLUTION_CANARY");
        await expect(workspace.readFile("answer.txt")).rejects.toThrow("Docker read failed");
        await expect(workspace.beginExecutedVerificationAttempt()).rejects.toMatchObject({
          reason: "source-container-verification-unsupported"
        });
      } finally {
        await workspace?.dispose();
      }
      const grade = await execFileAsync("sh", [path.join(taskRoot, "run-tests.sh")], {
        cwd: taskRoot,
        timeout: 5_000
      });
      expect(grade.stdout).toBe("live-grade-ok");
      expect(await hashFiles(taskRoot, privatePaths)).toBe(pristineHash);
      // The daemon is shared with other work, so counts of ALL containers/images/volumes/networks move for
      // reasons that are not this workspace's. What this workspace could leak is attributable: its own
      // named container and anything carrying its ownership label.
      const after = await liveDockerResidue();
      expect(after.owned).toEqual(baseline.owned);
      const leftover = (await execFileAsync("docker", ["ps", "--all", "--quiet", "--filter", `name=${containerName}`], { timeout: 30_000 })).stdout.trim();
      expect(leftover).toBe("");
      await rm(taskRoot, { recursive: true, force: true });
    },
    180_000
  );
});

interface FakeDockerContainer {
  readonly id: string;
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

interface FakeDockerConfig {
  readonly imageVolumes?: Readonly<Record<string, unknown>>;
  readonly containerVolumes?: Readonly<Record<string, unknown>>;
  readonly hostConfigPatch?: Readonly<Record<string, unknown>>;
  readonly mounts?: readonly unknown[];
  readonly initialContainers?: readonly FakeDockerContainer[];
  readonly replaceNameBeforeRm?: boolean;
  readonly rmAlwaysFail?: boolean;
  readonly containerIdInspectionOverride?: string;
  readonly inspectWaitFile?: string;
  readonly inspectReadyFile?: string;
  readonly execDelayMs?: number;
  readonly execWaitFile?: string;
  readonly execIgnoreSigterm?: boolean;
  readonly execReadyFile?: string;
  readonly startWaitFile?: string;
  readonly ambiguousCreate?: "late" | "absent";
  readonly lateCreateDelayMs?: number;
  readonly createDelayMs?: number;
  readonly hangStage?: "start";
  readonly startAlwaysFail?: boolean;
}

interface FakeDockerState {
  readonly containers: Array<{
    id: string;
    name: string;
    labels: Record<string, string>;
    imageId?: string;
    running?: boolean;
  }>;
  /** Creates the fake daemon accepted but has not made visible yet (`ambiguousCreate: "late"`). */
  readonly pendingCreates?: ReadonlyArray<{ readonly readyAt: number }>;
  readonly replaced?: boolean;
}

interface FakeDocker {
  readonly task: (id: string, paths?: { readonly dockerCompose?: boolean }) => Promise<TerminalBenchTask>;
  readonly root: string;
  readonly dockerExecutable: string;
  readonly commands: () => Promise<string[][]>;
  readonly state: () => Promise<FakeDockerState>;
  readonly update: (patch: Partial<FakeDockerConfig>) => Promise<void>;
}

async function withFakeDocker<T>(
  initialConfig: FakeDockerConfig,
  callback: (fake: FakeDocker) => Promise<T>
): Promise<T> {
  const root = await mkdtemp(path.join(testTempBase, "fake-"));
  const executable = path.join(root, "docker");
  const configPath = path.join(root, "config.json");
  const statePath = path.join(root, "state.json");
  const logPath = path.join(root, "commands.jsonl");
  let config: FakeDockerConfig = initialConfig;
  await writeFile(configPath, JSON.stringify(config), "utf8");
  await writeFile(statePath, JSON.stringify({
    containers: (initialConfig.initialContainers ?? []).map((container) => ({ ...container }))
  }), "utf8");
  await writeFile(logPath, "", "utf8");
  await writeFile(executable, fakeDockerProgram(), "utf8");
  await chmod(executable, 0o755);

  const previousPath = process.env["PATH"];
  const previousConfig = process.env["OMEGA_FAKE_DOCKER_CONFIG"];
  const previousState = process.env["OMEGA_FAKE_DOCKER_STATE"];
  const previousLog = process.env["OMEGA_FAKE_DOCKER_LOG"];
  process.env["PATH"] = `${root}${path.delimiter}${previousPath ?? ""}`;
  process.env["OMEGA_FAKE_DOCKER_CONFIG"] = configPath;
  process.env["OMEGA_FAKE_DOCKER_STATE"] = statePath;
  process.env["OMEGA_FAKE_DOCKER_LOG"] = logPath;

  const fake: FakeDocker = {
    root,
    dockerExecutable: executable,
    task: async (id, paths = {}) => {
      const taskRoot = await mkdtemp(path.join(root, "task-"));
      return createTask(taskRoot, id, paths);
    },
    commands: async () => {
      const content = await readFile(logPath, "utf8");
      return content.split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
    },
    state: async () => JSON.parse(await readFile(statePath, "utf8")) as FakeDockerState,
    update: async (patch) => {
      config = { ...config, ...patch };
      await writeFile(configPath, JSON.stringify(config), "utf8");
    }
  };

  try {
    return await callback(fake);
  } finally {
    restoreEnvironment("PATH", previousPath);
    restoreEnvironment("OMEGA_FAKE_DOCKER_CONFIG", previousConfig);
    restoreEnvironment("OMEGA_FAKE_DOCKER_STATE", previousState);
    restoreEnvironment("OMEGA_FAKE_DOCKER_LOG", previousLog);
    await rm(root, { recursive: true, force: true });
  }
}

function fakeDockerProgram(): string {
  return String.raw`#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const configPath = process.env.OMEGA_FAKE_DOCKER_CONFIG;
const statePath = process.env.OMEGA_FAKE_DOCKER_STATE;
const logPath = process.env.OMEGA_FAKE_DOCKER_LOG;
const imageId = "sha256:" + "a".repeat(64);
const containerId = "b".repeat(64);
const lateContainerId = "c".repeat(64);
const foreignContainerId = "f".repeat(64);
const load = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (state) => {
  const temporary = statePath + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(state));
  fs.renameSync(temporary, statePath);
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const config = load(configPath);

const safeInspection = (container) => ({
  Id: container.id,
  Image: container.imageId || imageId,
  Config: {
    Labels: container.labels || {},
    WorkingDir: "/app",
    Entrypoint: ["sleep"],
    Cmd: ["infinity"],
    Healthcheck: { Test: ["NONE"] },
    Volumes: config.containerVolumes || null
  },
  HostConfig: {
    NetworkMode: "none",
    Privileged: false,
    Binds: null,
    Mounts: null,
    Devices: [],
    DeviceRequests: null,
    DeviceCgroupRules: null,
    CapAdd: null,
    CapDrop: null,
    SecurityOpt: null,
    VolumesFrom: null,
    Links: null,
    ExtraHosts: null,
    GroupAdd: null,
    Dns: null,
    DnsOptions: null,
    DnsSearch: null,
    PortBindings: {},
    Tmpfs: null,
    StorageOpt: null,
    Sysctls: null,
    Ulimits: null,
    PidMode: "",
    IpcMode: "private",
    UTSMode: "",
    UsernsMode: "",
    CgroupnsMode: "private",
    CgroupParent: "",
    Isolation: "",
    PublishAllPorts: false,
    AutoRemove: false,
    ReadonlyRootfs: false,
    OomKillDisable: null,
    Init: null,
    RestartPolicy: { Name: "no", MaximumRetryCount: 0 },
    LogConfig: { Type: "json-file", Config: {} },
    ConsoleSize: [0, 0],
    ShmSize: 67108864,
    Runtime: "runc",
    MaskedPaths: ["/proc/kcore"],
    ReadonlyPaths: ["/proc/sys"],
    ...(config.hostConfigPatch || {})
  },
  Mounts: config.mounts || []
});

fs.appendFileSync(logPath, JSON.stringify(args) + "\n");
const state = load(statePath);
const now = Date.now();
const readyCreates = (state.pendingCreates || []).filter((pending) => pending.readyAt <= now);
if (readyCreates.length > 0) {
  for (const pending of readyCreates) {
    if (!state.containers.some((current) => current.name === pending.container.name)) {
      state.containers.push(pending.container);
    }
  }
  state.pendingCreates = (state.pendingCreates || []).filter((pending) => pending.readyAt > now);
  save(state);
}
const findContainer = (reference) => state.containers.find((container) => (
  container.id === reference || container.name === reference
));
const absent = (reference) => {
  process.stderr.write("Error: No such container: " + reference + "\n");
  process.exit(1);
};
const labelsFromArgs = () => {
  const labels = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--label") continue;
    const value = args[index + 1] || "";
    const separator = value.indexOf("=");
    labels[value.slice(0, separator)] = value.slice(separator + 1);
  }
  return labels;
};

if (args[0] === "image" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify({
    Id: imageId,
    Config: { Volumes: config.imageVolumes || null }
  }) + "\n");
  process.exit(0);
}

if (args[0] === "inspect") {
  if (config.inspectReadyFile) fs.writeFileSync(config.inspectReadyFile, "ready\n");
  if (config.inspectWaitFile) {
    const waitDeadline = Date.now() + 10000;
    while (!fs.existsSync(config.inspectWaitFile) && Date.now() < waitDeadline) sleep(10);
    if (!fs.existsSync(config.inspectWaitFile)) {
      process.stderr.write("controlled inspect release file did not appear\n");
      process.exit(70);
    }
  }
  process.stdout.write("/app\n");
  process.exit(0);
}

if (args[0] === "container" && args[1] === "inspect") {
  const format = args[3];
  const reference = args[4];
  const container = findContainer(reference);
  if (!container) absent(reference);
  if (format === "{{json .Id}}") {
    process.stdout.write(JSON.stringify(config.containerIdInspectionOverride ?? container.id) + "\n");
  } else if (format === "{{json .}}") {
    process.stdout.write(JSON.stringify(safeInspection(container)) + "\n");
  } else if (format.includes(".Config.Labels")) {
    process.stdout.write(JSON.stringify(container.id) + "\n" + JSON.stringify(container.labels || {}) + "\n");
  } else {
    process.stderr.write("unsupported inspect format\n");
    process.exit(64);
  }
  process.exit(0);
}

if (args[0] === "create") {
  if (config.createDelayMs) sleep(config.createDelayMs);
  const name = args[args.indexOf("--name") + 1];
  if (findContainer(name)) {
    process.stderr.write("Conflict: container name is already in use\n");
    process.exit(1);
  }
  const container = {
    id: containerId,
    name,
    labels: labelsFromArgs(),
    imageId: args[args.length - 2],
    running: false
  };
  if (config.ambiguousCreate === "late") {
    const late = { ...container, id: lateContainerId };
    state.pendingCreates = [
      ...(state.pendingCreates || []),
      { container: late, readyAt: Date.now() + (config.lateCreateDelayMs || 100) }
    ];
    save(state);
    sleep(10000);
    process.exit(0);
  }
  if (config.ambiguousCreate === "absent") {
    sleep(10000);
    process.exit(0);
  }
  state.containers.push(container);
  save(state);
  process.stdout.write(container.id + "\n");
  process.exit(0);
}

if (args[0] === "start") {
  if (config.startWaitFile) {
    const waitDeadline = Date.now() + 10000;
    while (!fs.existsSync(config.startWaitFile) && Date.now() < waitDeadline) sleep(10);
    if (!fs.existsSync(config.startWaitFile)) {
      process.stderr.write("controlled start release file did not appear\n");
      process.exit(70);
    }
  } else if (config.hangStage === "start") {
    sleep(10000);
  }
  const container = findContainer(args[1]);
  if (!container) absent(args[1]);
  if (config.startAlwaysFail) {
    process.stderr.write("injected start failure\n");
    process.exit(71);
  }
  container.running = true;
  save(state);
  process.stdout.write(container.id + "\n");
  process.exit(0);
}

if (args[0] === "exec") {
  if (config.execIgnoreSigterm) {
    process.on("SIGTERM", () => {});
    if (config.execReadyFile) fs.writeFileSync(config.execReadyFile, "ready\n");
  }
  if (config.execDelayMs) sleep(config.execDelayMs);
  if (config.execWaitFile) {
    const waitDeadline = Date.now() + 10000;
    while (!fs.existsSync(config.execWaitFile) && Date.now() < waitDeadline) sleep(10);
    if (!fs.existsSync(config.execWaitFile)) {
      process.stderr.write("controlled exec release file did not appear\n");
      process.exit(70);
    }
  }
  if (args.includes("find")) {
    process.exit(0);
  }
  if (args.includes("cat")) {
    process.stderr.write("cat: /app/solution.sh: No such file or directory\n");
    process.exit(1);
  }
  process.stdout.write("ok\n");
  process.exit(0);
}

if (args[0] === "rm" && args[1] === "-f") {
  const reference = args[2];
  const container = findContainer(reference);
  if (!container) absent(reference);
  if (config.replaceNameBeforeRm && !state.replaced) {
    const originalName = container.name;
    container.name = "detached-" + container.id;
    state.containers.push({
      id: foreignContainerId,
      name: originalName,
      labels: { owner: "foreign" },
      imageId
    });
    state.replaced = true;
    save(state);
  }
  if (config.rmAlwaysFail) {
    process.stderr.write("injected rm failure\n");
    process.exit(1);
  }
  state.containers = state.containers.filter((current) => current.id !== reference);
  save(state);
  process.stdout.write(reference + "\n");
  process.exit(0);
}

process.stderr.write("unexpected fake Docker command: " + args.join(" ") + "\n");
process.exit(64);
`;
}

async function createTask(
  taskRoot: string,
  id: string,
  paths: { readonly dockerCompose?: boolean } = {}
): Promise<TerminalBenchTask> {
  await mkdir(taskRoot, { recursive: true });
  await writeFile(path.join(taskRoot, "answer.txt"), "omega\n", "utf8");
  const dockerCompose = paths.dockerCompose ? path.join(taskRoot, "docker-compose.yaml") : undefined;
  if (dockerCompose !== undefined) {
    await writeFile(dockerCompose, "services:\n  client:\n    image: alpine:3.20\n", "utf8");
  }
  return {
    id,
    taskDir: taskRoot,
    instruction: "Leave answer.txt unchanged.",
    tags: [],
    paths: {
      taskYaml: path.join(taskRoot, "task.yaml"),
      ...(dockerCompose !== undefined ? { dockerCompose } : {})
    },
    raw: {}
  };
}

function createDirectWorkspace(
  task: TerminalBenchTask,
  options: TerminalBenchDockerWorkspaceOptions = {}
): Promise<TerminalBenchDockerWorkspace> {
  return TerminalBenchDockerWorkspace.create(task, {
    image: "alpine:3.20",
    build: false,
    network: "none",
    containerName: `workspace-${randomUUID()}`,
    startupTimeoutMs: 500,
    ...options
  });
}

function verificationPlan(): TerminalBenchDockerVerificationAttemptPlan {
  return {
    sourceContainerName: "source",
    sourceContainerId: "d".repeat(64),
    ownershipToken: randomUUID(),
    attemptContainerName: "attempt",
    attemptImage: "attempt:latest",
    snapshotImage: "snapshot:latest",
    snapshotContainerName: "snapshot-container",
    workspaceRoot: "/app",
    stagingRoot: path.join(testTempBase, "verifier-plan")
  };
}

function restoreEnvironment(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

async function expectControlledAgentExecUnbounded(
  run: () => Promise<{ readonly exitCode: number; readonly timedOut: boolean }>,
  releaseFile: string,
  virtualDurationMs: number
): Promise<void> {
  let running: Promise<{ readonly exitCode: number; readonly timedOut: boolean }> | undefined;
  vi.useFakeTimers();
  try {
    let settled = false;
    running = run().finally(() => {
      settled = true;
    });
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(virtualDurationMs);
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await writeFile(releaseFile, "release\n", "utf8");
    vi.useRealTimers();
    await expect(running).resolves.toMatchObject({ exitCode: 0, timedOut: false });
  } finally {
    await writeFile(releaseFile, "release\n", "utf8");
    vi.useRealTimers();
    await running?.catch(() => undefined);
  }
}

async function waitForCommand(fake: FakeDocker, predicate: (args: string[]) => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() <= deadline) {
    if ((await fake.commands()).some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for fake Docker command");
}

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() <= deadline) {
    try {
      await readFile(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`timed out waiting for file ${filePath}`);
}

async function hashFiles(root: string, relativePaths: readonly string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const relativePath of [...relativePaths].sort()) {
    hash.update(relativePath);
    hash.update("\0");
    hash.update(await readFile(path.join(root, relativePath)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function liveDockerResidue(): Promise<{
  readonly containers: readonly string[];
  readonly images: readonly string[];
  readonly volumes: readonly string[];
  readonly networks: readonly string[];
  readonly owned: readonly string[];
}> {
  const list = async (args: string[]): Promise<string[]> => {
    const { stdout } = await execFileAsync("docker", args, { timeout: 60_000 });
    return [...new Set(stdout.split("\n").map((value) => value.trim()).filter(Boolean))].sort();
  };
  return {
    containers: await list(["ps", "--all", "--quiet"]),
    images: await list(["image", "ls", "--all", "--quiet", "--no-trunc"]),
    volumes: await list(["volume", "ls", "--quiet"]),
    networks: await list(["network", "ls", "--quiet"]),
    owned: await list(["ps", "--all", "--quiet", "--filter", "label=omega.terminal-bench.role=workspace"])
  };
}
