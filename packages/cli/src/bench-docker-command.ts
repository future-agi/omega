import { rm } from "node:fs/promises";
import path from "node:path";
import {
  assertDockerSmokeGraderShell,
  proveDockerSmokeContainer,
  type DockerSmokeContainerProof
} from "./bench-docker-smoke-fixture.js";
import {
  TerminalBenchDockerWorkspace,
  createTerminalBenchDockerWorkspacePlan,
  createTerminalBenchDockerWorkspaceSmokeTask,
  loadTerminalBenchTask,
  terminalBenchDockerWorkspaceBuildCommand,
  terminalBenchDockerWorkspaceDependencyStartCommand,
  terminalBenchDockerWorkspaceDisposeCommands,
  terminalBenchDockerWorkspaceExecCommand,
  terminalBenchDockerWorkspaceStartCommand,
  validateTerminalBenchTask,
  type TerminalBenchDockerWorkspaceCommandPlan,
  type TerminalBenchDockerWorkspaceOptions,
  type TerminalBenchDockerWorkspacePlan,
  type TerminalBenchDockerWorkspaceSmokeTask,
  type TerminalBenchTask,
  type TerminalBenchValidationResult
} from "@omega/bench";
import type { JsonObject } from "@omega/core";

export async function benchDockerPlanCommand(args: string[]): Promise<number> {
  const task = await loadTerminalBenchTask(requiredTaskDir(args, "docker-plan"));
  const plan = await createTerminalBenchDockerWorkspacePlan(task, terminalBenchDockerWorkspaceOptionsFromArgs(task, args));
  printBenchDockerPlan({
    task,
    plan,
    commands: terminalBenchDockerPlanCommands(task, plan),
    json: hasFlag(args, "--json")
  });
  return 0;
}

export async function benchDockerSmokeCommand(args: string[]): Promise<number> {
  const keepSandbox = hasFlag(args, "--keep-sandbox");
  const keepTaskDir = hasFlag(args, "--keep") || keepSandbox;
  const baseDir = path.resolve(valueAfter(args, "--workspace") ?? ".omega/tmp");
  const smoke = await createTerminalBenchDockerWorkspaceSmokeTask({
    baseDir,
    image: valueAfter(args, "--image") ?? valueAfter(args, "--docker-image") ?? "node:22.18.0",
    compose: hasFlag(args, "--compose") || hasFlag(args, "--compose-sidecar"),
    composeSidecar: hasFlag(args, "--compose-sidecar"),
    containerWorkdir: valueAfter(args, "--container-workdir") ?? "/app"
  });
  const composeDependencyServices = [
    ...(smoke.composeSidecarService !== undefined ? [smoke.composeSidecarService] : []),
    ...valuesAfter(args, "--compose-dependency-service")
  ];
  let workspace: TerminalBenchDockerWorkspace | undefined;

  try {
    const task = await loadTerminalBenchTask(smoke.taskDir);
    // GATE-CT-001 — the resolved image must reach the WORKSPACE, not only the generated Dockerfile.
    // It reached the Dockerfile alone while `create` got `build: true` and no image, so the public-
    // alpha assertion refused every run with "an explicit prebuilt image is required" — including
    // the run that had just supplied `--image alpine:latest`. A direct prebuilt image is never built
    // and never deleted on dispose: it belongs to the host's cache, not to this run.
    workspace = await TerminalBenchDockerWorkspace.create(task, {
      compose: smoke.compose,
      ...(smoke.composeService !== undefined ? { composeService: smoke.composeService } : {}),
      containerWorkdir: smoke.containerWorkdir,
      ...(smoke.compose
        ? { build: true, removeImageOnDispose: hasFlag(args, "--remove-image") }
        : { image: smoke.image, build: false, removeImageOnDispose: false }),
      network: parseNetwork(valueAfter(args, "--network") ?? "none"),
      ...(composeDependencyServices.length > 0 ? { composeDependencyServices } : {}),
      ...(hasFlag(args, "--compose-wait-dependencies") || smoke.composeSidecarService !== undefined
        ? { composeWaitForDependencies: true }
        : {}),
      ...optionalPositiveInt(args, "--compose-wait-timeout-sec", "composeWaitTimeoutSec"),
      ...(valueAfter(args, "--container-name") !== undefined ? { containerName: valueAfter(args, "--container-name")! } : {})
    });

    // The public-alpha container is mount-free by design, so the fixture is seeded over the
    // workspace's own file bridge and proved by reading it back — see bench-docker-smoke-fixture.ts.
    await assertDockerSmokeGraderShell(workspace, smoke.image);
    const proof = await proveDockerSmokeContainer({
      sandbox: workspace,
      taskDir: smoke.taskDir,
      expectedAnswer: smoke.expectedAnswer
    });
    const validation = await validateTerminalBenchTask(task, {
      sandbox: workspace,
      ...optionalPositiveInt(args, "--test-timeout-ms", "testTimeoutMs")
    });

    printBenchDockerSmoke({
      task,
      smoke,
      workspace,
      validation,
      proof,
      keepTaskDir,
      keepSandbox,
      json: hasFlag(args, "--json")
    });

    return verdictCode(validation.passed && proof.roundTripPassed ? 0 : 1);
  } finally {
    if (workspace !== undefined && !keepSandbox) {
      await workspace.dispose();
    }
    if (!keepTaskDir) {
      await rm(smoke.taskDir, { recursive: true, force: true });
    }
  }
}

export function terminalBenchDockerWorkspaceOptionsFromArgs(
  task: TerminalBenchTask,
  args: readonly string[]
): TerminalBenchDockerWorkspaceOptions {
  // GATE-CT-001 — `--image` is the flag the command's own help advertises, and the flag
  // `docker-smoke` reads. `docker-plan` read only `--docker-image`, so `--image alpine:latest`
  // silently resolved to "no image at all" and was refused for omitting the image it was given.
  const image = valueAfter(args, "--docker-image") ?? valueAfter(args, "--image");
  const composeDependencyServices = valuesAfter(args, "--compose-dependency-service");
  return {
    ...(image ? { image } : {}),
    ...(valueAfter(args, "--compose-file") ? { composeFile: path.resolve(valueAfter(args, "--compose-file")!) } : {}),
    ...(valueAfter(args, "--compose-project-directory")
      ? { composeProjectDirectory: path.resolve(valueAfter(args, "--compose-project-directory")!) }
      : {}),
    ...(valueAfter(args, "--compose-project") ? { composeProject: valueAfter(args, "--compose-project")! } : {}),
    ...(valueAfter(args, "--compose-service") ? { composeService: valueAfter(args, "--compose-service")! } : {}),
    ...(valueAfter(args, "--container-workdir") ? { containerWorkdir: valueAfter(args, "--container-workdir")! } : {}),
    ...(composeDependencyServices.length > 0 ? { composeDependencyServices } : {}),
    ...(hasFlag(args, "--compose-wait-dependencies") ? { composeWaitForDependencies: true } : {}),
    ...optionalPositiveInt(args, "--compose-wait-timeout-sec", "composeWaitTimeoutSec"),
    ...(hasFlag(args, "--compose") ? { compose: true } : {}),
    build: hasFlag(args, "--docker-build") || (!image && Boolean(task.paths.dockerfile)),
    network: parseNetwork(valueAfter(args, "--network") ?? "none"),
    removeImageOnDispose: hasFlag(args, "--remove-image")
  };
}

function terminalBenchDockerPlanCommands(
  task: TerminalBenchTask,
  plan: TerminalBenchDockerWorkspacePlan
): {
  readonly build?: TerminalBenchDockerWorkspaceCommandPlan;
  readonly dependencies?: TerminalBenchDockerWorkspaceCommandPlan;
  readonly start: TerminalBenchDockerWorkspaceCommandPlan;
  readonly sampleExec: TerminalBenchDockerWorkspaceCommandPlan;
  readonly dispose: readonly TerminalBenchDockerWorkspaceCommandPlan[];
} {
  const dependencyStart = terminalBenchDockerWorkspaceDependencyStartCommand(plan);
  return {
    ...(plan.build ? { build: terminalBenchDockerWorkspaceBuildCommand(plan) } : {}),
    ...(dependencyStart !== undefined ? { dependencies: dependencyStart } : {}),
    start: terminalBenchDockerWorkspaceStartCommand(plan, task.taskDir),
    sampleExec: terminalBenchDockerWorkspaceExecCommand(plan, { command: "pwd" }),
    dispose: terminalBenchDockerWorkspaceDisposeCommands(plan)
  };
}

function printBenchDockerPlan(input: {
  readonly task: TerminalBenchTask;
  readonly plan: TerminalBenchDockerWorkspacePlan;
  readonly commands: ReturnType<typeof terminalBenchDockerPlanCommands>;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      task: summarizeTask(input.task),
      plan: input.plan,
      commands: {
        ...(input.commands.build !== undefined ? { build: terminalBenchDockerCommandPlanToJson(input.commands.build) } : {}),
        ...(input.commands.dependencies !== undefined ? { dependencies: terminalBenchDockerCommandPlanToJson(input.commands.dependencies) } : {}),
        start: terminalBenchDockerCommandPlanToJson(input.commands.start),
        sampleExec: terminalBenchDockerCommandPlanToJson(input.commands.sampleExec),
        dispose: input.commands.dispose.map(terminalBenchDockerCommandPlanToJson)
      }
    });
    return;
  }

  const lines = [
    `Docker plan: ${input.task.id}`,
    `Mode: ${input.plan.mode}`,
    `Workdir: ${input.plan.containerWorkdir}`,
    input.plan.image !== undefined ? `Image: ${input.plan.image}` : undefined,
    input.plan.composeFile !== undefined ? `Compose file: ${input.plan.composeFile}` : undefined,
    input.plan.composeProject !== undefined ? `Compose project: ${input.plan.composeProject}` : undefined,
    input.plan.composeService !== undefined ? `Compose service: ${input.plan.composeService}` : undefined,
    input.plan.composeDependencyServices !== undefined && input.plan.composeDependencyServices.length > 0
      ? `Compose dependencies: ${input.plan.composeDependencyServices.join(", ")}${input.plan.composeWaitForDependencies ? " (wait)" : ""}`
      : undefined,
    `Network: ${input.plan.network}`,
    `Build: ${input.plan.build ? "yes" : "no"}`,
    "",
    "Commands:",
    input.commands.build !== undefined ? `  build: ${formatTerminalBenchDockerCommandPlan(input.commands.build)}` : undefined,
    input.commands.dependencies !== undefined ? `  dependencies: ${formatTerminalBenchDockerCommandPlan(input.commands.dependencies)}` : undefined,
    `  start: ${formatTerminalBenchDockerCommandPlan(input.commands.start)}`,
    `  sample exec: ${formatTerminalBenchDockerCommandPlan(input.commands.sampleExec)}`,
    "  dispose:",
    ...input.commands.dispose.map((command) => `    - ${formatTerminalBenchDockerCommandPlan(command)}`)
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printBenchDockerSmoke(input: {
  readonly task: TerminalBenchTask;
  readonly smoke: TerminalBenchDockerWorkspaceSmokeTask;
  readonly workspace: TerminalBenchDockerWorkspace;
  readonly validation: TerminalBenchValidationResult;
  readonly proof: DockerSmokeContainerProof;
  readonly keepTaskDir: boolean;
  readonly keepSandbox: boolean;
  readonly json: boolean;
}): void {
  const passed = input.validation.passed && input.proof.roundTripPassed;

  if (input.json) {
    writeJson({
      passed,
      task: summarizeTask(input.task),
      fixture: {
        taskDir: input.smoke.taskDir,
        compose: input.smoke.compose,
        image: input.smoke.image,
        containerWorkdir: input.smoke.containerWorkdir,
        expectedAnswer: input.smoke.expectedAnswer,
        ...(input.smoke.composeService !== undefined ? { composeService: input.smoke.composeService } : {}),
        ...(input.smoke.composeSidecarService !== undefined
          ? {
              composeSidecarService: input.smoke.composeSidecarService,
              composeSidecarPort: input.smoke.composeSidecarPort
            }
          : {})
      },
      sandbox: {
        mode: "docker",
        workspaceMode: input.workspace.workspaceMode,
        containerName: input.workspace.containerName,
        containerWorkdir: input.workspace.containerWorkdir,
        ...(input.workspace.composeProject !== undefined ? { composeProject: input.workspace.composeProject } : {}),
        ...(input.workspace.composeService !== undefined ? { composeService: input.workspace.composeService } : {})
      },
      validation: summarizeValidation(input.validation),
      containerProof: {
        passed: input.proof.roundTripPassed,
        seeded: [...input.proof.seeded],
        path: `${input.workspace.containerWorkdir}/answer.txt`,
        answer: input.proof.answer
      },
      // The task directory is private grader input and is never shared with the container.
      workspaceIsolation: { taskDirShared: false, mounts: 0 },
      cleanup: {
        taskDirKept: input.keepTaskDir,
        sandboxKept: input.keepSandbox
      }
    });
    return;
  }

  const lines = [
    `Docker smoke: ${passed ? "passed" : "failed"}`,
    `Task: ${input.task.id}`,
    `Task dir: ${input.task.taskDir}`,
    `Workspace: ${input.workspace.workspaceMode}${input.workspace.composeService ? ` (${input.workspace.composeService})` : ""}`,
    input.smoke.composeSidecarService !== undefined
      ? `Dependency: ${input.smoke.composeSidecarService}:${input.smoke.composeSidecarPort ?? ""}`
      : undefined,
    `Container: ${input.workspace.containerName}`,
    `Image: ${input.smoke.image}`,
    `Validation: ${input.validation.passed ? "passed" : "failed"} (${input.validation.durationMs}ms)`,
    `Container round trip: ${input.proof.roundTripPassed ? "passed" : "failed"} (wrote and read back ${input.workspace.containerWorkdir}/answer.txt)`,
    `Seeded in container: ${input.proof.seeded.join(", ")} (the task directory is never shared with the container)`,
    input.keepTaskDir ? `Smoke task kept at: ${input.task.taskDir}` : undefined,
    input.keepSandbox ? `Container kept: ${input.workspace.containerName}` : undefined,
    input.validation.result.stdout ? `stdout:\n${input.validation.result.stdout}` : undefined,
    input.validation.result.stderr ? `stderr:\n${input.validation.result.stderr}` : undefined
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function terminalBenchDockerCommandPlanToJson(command: TerminalBenchDockerWorkspaceCommandPlan): JsonObject {
  return {
    command: command.command,
    args: [...command.args],
    shell: formatTerminalBenchDockerCommandPlan(command)
  };
}

function formatTerminalBenchDockerCommandPlan(command: TerminalBenchDockerWorkspaceCommandPlan): string {
  return [command.command, ...command.args].map(shellQuoteCli).join(" ");
}

function summarizeTask(task: TerminalBenchTask): JsonObject {
  return {
    id: task.id,
    taskDir: task.taskDir,
    instruction: task.instruction,
    metadata: {
      authorName: task.authorName ?? "",
      authorEmail: task.authorEmail ?? "",
      difficulty: task.difficulty ?? "",
      category: task.category ?? "",
      tags: task.tags,
      parserName: task.parserName ?? "",
      maxAgentTimeoutSec: task.maxAgentTimeoutSec ?? 0,
      maxTestTimeoutSec: task.maxTestTimeoutSec ?? 0,
      runTestsInSameShell: task.runTestsInSameShell ?? false,
      disableAsciinema: task.disableAsciinema ?? false,
      expertTimeEstimateMin: task.expertTimeEstimateMin ?? 0,
      juniorTimeEstimateMin: task.juniorTimeEstimateMin ?? 0
    },
    paths: {
      taskYaml: task.paths.taskYaml,
      dockerfile: Boolean(task.paths.dockerfile),
      dockerCompose: Boolean(task.paths.dockerCompose),
      runTests: Boolean(task.paths.runTests),
      testsDir: Boolean(task.paths.testsDir),
      solutionPresent: Boolean(task.paths.solution)
    }
  };
}

function summarizeValidation(validation: TerminalBenchValidationResult): JsonObject {
  return {
    taskId: validation.taskId,
    passed: validation.passed,
    durationMs: validation.durationMs,
    command: validation.command,
    ...(validation.pristineGraded !== undefined ? { pristineGraded: validation.pristineGraded } : {}),
    result: {
      exitCode: validation.result.exitCode,
      timedOut: validation.result.timedOut,
      stdout: validation.result.stdout,
      stderr: validation.result.stderr
    }
  };
}

function requiredTaskDir(args: readonly string[], command: string): string {
  const taskDir = valueAfter(args, "--task") ?? (args[0]?.startsWith("--") ? undefined : args[0]);
  if (!taskDir) {
    throw new Error(`Usage: omega bench ${command} <taskDir>`);
  }
  return taskDir;
}

function parseNetwork(value: string): "none" | "egress" | "full" {
  if (value === "none" || value === "egress" || value === "full") {
    return value;
  }
  throw new Error(`Unsupported network mode: ${value}`);
}

function optionalPositiveInt<T extends string>(args: readonly string[], flag: string, key: T): Record<T, number> | Record<string, never> {
  const parsed = optionalInt(args, flag);
  return parsed && parsed > 0 ? { [key]: parsed } as Record<T, number> : {};
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function shellQuoteCli(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
import { verdictCode } from "./telemetry/exit-reason.js";
