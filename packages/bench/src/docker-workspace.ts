import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import type {
  Sandbox,
  SandboxCommandResult,
  SandboxExecutedVerificationAttempt,
  SandboxExecutedVerificationAttemptOptions,
  SandboxRunCommand
} from "@omega/core";
import { createId, SandboxExecutedVerificationInconclusiveError } from "@omega/core";
import type { TerminalBenchTask } from "./types.js";
import {
  terminalBenchBridgeCommandIntegrityViolation,
  terminalBenchBridgeReadOnlyAssetTokensFromPaths,
  redactTerminalBenchBridgeProtectedOutput,
  type TerminalBenchBridgeIntegrityPolicy,
  type TerminalBenchBridgeIntegrityViolation
} from "./official-bridge-integrity.js";

export interface TerminalBenchDockerWorkspaceOptions {
  readonly image?: string;
  readonly imageTag?: string;
  readonly containerName?: string;
  readonly containerWorkdir?: string;
  readonly dockerfile?: string;
  readonly compose?: boolean;
  readonly composeFile?: string;
  readonly composeProjectDirectory?: string;
  readonly composeProject?: string;
  readonly composeService?: string;
  readonly composeDependencyServices?: readonly string[];
  readonly composeWaitForDependencies?: boolean;
  readonly composeWaitTimeoutSec?: number;
  readonly network?: "none" | "egress" | "full";
  readonly build?: boolean;
  readonly removeImageOnDispose?: boolean;
  readonly startupTimeoutMs?: number;
}

export interface TerminalBenchDockerExecSandboxOptions {
  readonly containerName: string;
  /**
   * Absolute host path to the Docker CLI used for every command issued by the
   * attached-container adapter. Defaults to resolving `docker` through PATH.
   */
  readonly dockerExecutable?: string;
  readonly initialCwd?: string;
  readonly fallbackCwd?: string;
  readonly integrityPolicy?: TerminalBenchBridgeIntegrityPolicy;
  readonly integrityViolations?: TerminalBenchBridgeIntegrityViolation[];
  readonly discoverReadOnlyAssets?: boolean;
  readonly readOnlyAssetExtensions?: readonly string[];
  readonly readOnlyAssetRoots?: readonly string[];
  /**
   * Declare that an executed check depends on source-owned networking or
   * sidecars. A network-isolated clone cannot produce a conclusive result.
   */
  readonly verificationRequiresSourceServices?: boolean;
  /**
   * Bound for adapter-owned Docker inspection and verifier operations. Agent
   * exec deadlines come only from SandboxRunCommand.timeoutMs.
   */
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export type TerminalBenchDockerWorkspaceMode = "container" | "compose";

export interface TerminalBenchDockerWorkspacePlan {
  readonly mode: TerminalBenchDockerWorkspaceMode;
  readonly taskId: string;
  /** Per-instance provenance used before deleting any caller-visible Docker resource. */
  readonly ownershipToken: string;
  readonly containerName: string;
  readonly containerWorkdir: string;
  readonly network: "none" | "egress" | "full";
  readonly build: boolean;
  readonly removeImageOnDispose: boolean;
  readonly image?: string;
  readonly dockerfile?: string;
  readonly buildContext?: string;
  readonly composeFile?: string;
  readonly composeProjectDirectory?: string;
  readonly composeProject?: string;
  readonly composeService?: string;
  readonly composeDependencyServices?: readonly string[];
  readonly composeWaitForDependencies: boolean;
  readonly composeWaitTimeoutSec?: number;
}

export interface TerminalBenchDockerWorkspaceCommandPlan {
  readonly command: "docker";
  readonly args: readonly string[];
}

/**
 * A daemon-free description of the dedicated Docker resources used for one
 * executed-spec verification attempt.
 */
export interface TerminalBenchDockerVerificationAttemptPlan {
  readonly sourceContainerName: string;
  /** Immutable daemon identity used for staging commands after name-based inspection. */
  readonly sourceContainerId?: string;
  readonly ownershipToken: string;
  readonly attemptContainerName: string;
  readonly attemptImage: string;
  /** Short-lived committed image used only to export the source filesystem. */
  readonly snapshotImage: string;
  /** Disposable container used to export the committed filesystem. */
  readonly snapshotContainerName: string;
  /** Absolute in-container workspace path copied into the disposable clone. */
  readonly workspaceRoot: string;
  /** Host-only staging directory used because `docker cp` cannot copy container-to-container. */
  readonly stagingRoot: string;
}

export interface TerminalBenchDockerVerificationAttemptCommandPlan {
  readonly snapshot: TerminalBenchDockerWorkspaceCommandPlan;
  readonly create: TerminalBenchDockerWorkspaceCommandPlan;
  readonly copyWorkspaceFromSource: TerminalBenchDockerWorkspaceCommandPlan;
  readonly createSnapshotContainer: TerminalBenchDockerWorkspaceCommandPlan;
  readonly exportSnapshotFilesystem: TerminalBenchDockerWorkspaceCommandPlan;
  readonly importSanitizedImage: TerminalBenchDockerWorkspaceCommandPlan;
  readonly copyWorkspaceToAttempt: TerminalBenchDockerWorkspaceCommandPlan;
  readonly start: TerminalBenchDockerWorkspaceCommandPlan;
}

export interface TerminalBenchDockerVerificationAttemptResourceNames {
  readonly attemptContainerName: string;
  readonly attemptImage: string;
  readonly snapshotImage: string;
  readonly snapshotContainerName: string;
}

export type TerminalBenchDockerVerificationInconclusiveReason =
  | "source-network-enabled"
  | "source-compose-dependencies"
  | "source-services-required"
  | "source-shared-writable-mounts"
  | "source-pause-state-changed"
  | "source-pause-ownership-unproven"
  | "source-container-verification-unsupported"
  | "image-declares-volumes"
  | "workspace-shape-unsupported";

/**
 * The verifier deliberately has no source network or Compose sidecars. Treat
 * checks needing either as inconclusive rather than as a failed solution.
 *
 * Core recognizes the inherited protocol code at the executed-verification
 * boundary and maps this typed rejection to an inconclusive verification result.
 */
export class TerminalBenchDockerVerificationInconclusiveError extends SandboxExecutedVerificationInconclusiveError {
  constructor(
    reason: TerminalBenchDockerVerificationInconclusiveReason,
    detail: string
  ) {
    super(reason);
    this.name = "TerminalBenchDockerVerificationInconclusiveError";
    this.message = `executed verification is inconclusive: ${detail}`;
  }
}

export interface TerminalBenchDockerWorkspaceSmokeTaskOptions {
  readonly baseDir: string;
  readonly image?: string;
  readonly compose?: boolean;
  readonly composeSidecar?: boolean;
  readonly containerWorkdir?: string;
}

export interface TerminalBenchDockerWorkspaceSmokeTask {
  readonly taskDir: string;
  readonly image: string;
  readonly compose: boolean;
  readonly containerWorkdir: string;
  readonly expectedAnswer: string;
  readonly composeService?: string;
  readonly composeSidecarService?: string;
  readonly composeSidecarPort?: number;
}

export async function createTerminalBenchDockerWorkspaceSmokeTask(
  options: TerminalBenchDockerWorkspaceSmokeTaskOptions
): Promise<TerminalBenchDockerWorkspaceSmokeTask> {
  const baseDir = path.resolve(options.baseDir);
  const image = dockerPositionalIdentifier(options.image ?? "node:22.18.0", "smoke image");
  const containerWorkdir = smokeContainerWorkdir(options.containerWorkdir ?? "/app");
  const composeSidecar = options.composeSidecar ?? false;
  const compose = options.compose ?? composeSidecar;
  const expectedAnswer = "omega";
  if (composeSidecar && !compose) {
    throw new Error("Docker smoke compose sidecar requires Compose mode.");
  }
  await mkdir(baseDir, { recursive: true });
  const taskDir = await mkdtemp(path.join(baseDir, "omega-tbench-docker-smoke-"));

  await writeFile(
    path.join(taskDir, "task.yaml"),
    [
      "instruction: |-",
      "  Write omega into answer.txt.",
      "difficulty: smoke",
      "category: harness",
      "tags:",
      "  - omega",
      "  - terminal-bench",
      "  - docker",
      "parser_name: bash",
      "max_agent_timeout_sec: 10",
      "max_test_timeout_sec: 10"
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(taskDir, "run-tests.sh"),
    composeSidecar ? composeSidecarSmokeRunTests() : "#!/usr/bin/env bash\nset -euo pipefail\ntest \"$(cat answer.txt)\" = \"omega\"\n",
    { encoding: "utf8", mode: 0o755 }
  );

  if (compose) {
    const sidecarService = "sidecar";
    const sidecarPort = 31337;
    await writeFile(
      path.join(taskDir, "docker-compose.yaml"),
      YAML.stringify({
        services: {
          ...(composeSidecar
            ? {
                [sidecarService]: {
                  image,
                  command: [
                    "node",
                    "-e",
                    composeSidecarServerScript(sidecarPort, expectedAnswer)
                  ],
                  healthcheck: {
                    test: [
                      "CMD",
                      "node",
                      "-e",
                      composeSidecarHealthcheckScript(sidecarPort)
                    ],
                    interval: "1s",
                    timeout: "1s",
                    retries: 30,
                    start_period: "1s"
                  }
                }
              }
            : {}),
          client: {
            image,
            working_dir: containerWorkdir,
            volumes: [`.:${containerWorkdir}`],
            ...(composeSidecar
              ? {
                  depends_on: {
                    [sidecarService]: {
                      condition: "service_healthy"
                    }
                  }
                }
              : {})
          }
        }
      }),
      "utf8"
    );
    return {
      taskDir,
      image,
      compose,
      containerWorkdir,
      expectedAnswer,
      composeService: "client",
      ...(composeSidecar ? { composeSidecarService: sidecarService, composeSidecarPort: sidecarPort } : {})
    };
  }

  await writeFile(
    path.join(taskDir, "Dockerfile"),
    `FROM ${image}\nWORKDIR ${containerWorkdir}\n`,
    "utf8"
  );
  return { taskDir, image, compose, containerWorkdir, expectedAnswer };
}

function composeSidecarSmokeRunTests(): string {
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "test \"$(cat answer.txt)\" = \"omega\"",
    "for attempt in $(seq 1 30); do",
    "  if node <<'NODE'",
    "const net = require('net');",
    "const socket = net.createConnection({ host: 'sidecar', port: 31337 });",
    "let data = '';",
    "socket.setEncoding('utf8');",
    "socket.setTimeout(1000);",
    "socket.on('data', (chunk) => { data += chunk; });",
    "socket.on('end', () => { process.exit(data.trim() === 'omega' ? 0 : 2); });",
    "socket.on('timeout', () => { socket.destroy(); process.exit(3); });",
    "socket.on('error', () => { process.exit(4); });",
    "NODE",
    "  then",
    "    exit 0",
    "  fi",
    "  sleep 0.2",
    "done",
    "echo 'sidecar dependency did not respond with omega' >&2",
    "exit 1",
    ""
  ].join("\n");
}

function composeSidecarServerScript(port: number, response: string): string {
  return [
    "const net = require('net');",
    "const server = net.createServer((socket) => {",
    "  socket.on('error', () => undefined);",
    `  socket.end(${JSON.stringify(`${response}\n`)});`,
    "});",
    "server.on('error', (error) => { console.error(error); process.exit(1); });",
    `server.listen(${port}, '0.0.0.0');`
  ].join(" ");
}

function composeSidecarHealthcheckScript(port: number): string {
  return [
    "const net = require('net');",
    `const socket = net.createConnection({ host: '127.0.0.1', port: ${port} });`,
    "socket.setTimeout(1000);",
    "socket.on('connect', () => { socket.destroy(); process.exit(0); });",
    "socket.on('timeout', () => { socket.destroy(); process.exit(1); });",
    "socket.on('error', () => { process.exit(1); });"
  ].join(" ");
}

/**
 * Attaches Omega terminal tools to an existing Terminal-Bench container.
 *
 * Unlike {@link TerminalBenchDockerWorkspace}, this does not build/start a
 * container. It is for the official harness adapter, where the harness already
 * owns the task container and Omega must execute inside it. It preserves cwd
 * across commands so terminal.exec behaves like a persistent shell, while still
 * implementing the generic Sandbox interface used by OmegaRuntime.
 */
export class TerminalBenchDockerExecSandbox implements Sandbox {
  readonly mode = "docker" as const;
  /**
   * Output too long for a tool to return is saved here, not under the workdir: the task's tests run in that tree,
   * and the shell's working directory carries over between commands, so only an absolute folder always resolves.
   */
  readonly toolOutputDir = "/tmp/omega-tool-output";
  readonly containerName: string;
  readonly dockerExecutable: string;
  readonly integrityViolations: TerminalBenchBridgeIntegrityViolation[];
  private readonly fallbackCwd: string;
  private readonly integrityPolicy: TerminalBenchBridgeIntegrityPolicy | undefined;
  private readonly discoverReadOnlyAssets: boolean;
  private readonly readOnlyAssetExtensions: readonly string[] | undefined;
  private readonly readOnlyAssetRoots: readonly string[] | undefined;
  private readonly verificationRequiresSourceServices: boolean;
  private readonly lifecycleTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private cwd: string | undefined;
  private rootCwd: string | undefined;
  private readOnlyAssetPathTokens: string[] | undefined;
  private containerLostDetected = false;
  private commandScriptSeq = 0;

  /**
   * True once a `docker exec` has failed because the task container no longer exists (the harness
   * tore it down — e.g. on its own agent timeout). Every subsequent exec is futile, so the bridge
   * checks this to ABORT remaining work + verification retries instead of letting the model burn
   * turns (and the harness's budget) execing into a dead container.
   */
  get containerLost(): boolean {
    return this.containerLostDetected;
  }

  constructor(options: TerminalBenchDockerExecSandboxOptions) {
    this.containerName = dockerPositionalIdentifier(options.containerName, "source container name");
    this.dockerExecutable = dockerHostExecutable(options.dockerExecutable);
    this.cwd = options.initialCwd;
    this.rootCwd = options.initialCwd;
    this.fallbackCwd = options.fallbackCwd ?? options.initialCwd ?? "/app";
    this.integrityPolicy = options.integrityPolicy;
    this.integrityViolations = options.integrityViolations ?? [];
    this.discoverReadOnlyAssets = options.discoverReadOnlyAssets ?? true;
    this.readOnlyAssetExtensions = options.readOnlyAssetExtensions;
    this.readOnlyAssetRoots = options.readOnlyAssetRoots;
    this.verificationRequiresSourceServices = options.verificationRequiresSourceServices ?? false;
    this.lifecycleTimeoutMs = terminalBenchDockerBoundedLifecycleTimeoutMs(
      options.timeoutMs,
      300_000,
      "attached Docker lifecycle timeout"
    );
    this.maxOutputBytes = options.maxOutputBytes ?? 32 * 1024 * 1024;
  }

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    const agentExecTimeoutMs = terminalBenchDockerAgentExecTimeoutMs(command.timeoutMs);
    const commandText = sandboxRunCommandText(command);
    const integrityText = sandboxRunCommandIntegrityText(commandText, command.env, command.cwd);
    const staticViolation = this.staticIntegrityViolation(integrityText);
    if (staticViolation !== undefined) {
      const blockedViolation = blockedBeforeExecution(staticViolation);
      this.integrityViolations.push(blockedViolation);
      return {
        exitCode: 125,
        stdout: "",
        stderr: `bridge: blocked command by Terminal-Bench integrity policy: ${blockedViolation.reason}`,
        timedOut: false
      };
    }

    await this.ensureCwd(command.signal);
    const violation = await this.effectiveIntegrityViolation(integrityText);
    if (violation !== undefined) {
      const blockedViolation = blockedBeforeExecution(violation);
      this.integrityViolations.push(blockedViolation);
      return {
        exitCode: 125,
        stdout: "",
        stderr: `bridge: blocked command by Terminal-Bench integrity policy: ${blockedViolation.reason}`,
        timedOut: false
      };
    }

    const runCwd = this.resolveCommandCwd(command.cwd);
    const marker = "__OMEGA_CWD__";
    const b64 = Buffer.from(commandText, "utf8").toString("base64");
    const scriptPath = `/tmp/.omega_cmd_${process.pid}_${++this.commandScriptSeq}_${randomUUID()}.sh`;
    const cdPrefix = `cd ${shellQuote(runCwd)} 2>/dev/null || cd ${shellQuote(this.fallbackCwd)} 2>/dev/null || cd /;`;
    const wrapped = `${cdPrefix} __omega_cmd=${shellQuote(scriptPath)}; printf %s '${b64}' | base64 -d > "$__omega_cmd"; source "$__omega_cmd"; __omega_rc=$?; rm -f "$__omega_cmd"; printf '\\n${marker}%s\\n' "$(pwd)"; exit $__omega_rc`;
    const result = await runHostCommand({
      command: this.dockerExecutable,
      args: [
        "exec",
        "-i",
        ...envArgs(command.env),
        this.containerName,
        "bash",
        "-lc",
        wrapped
      ],
      ...(agentExecTimeoutMs !== undefined ? { timeoutMs: agentExecTimeoutMs } : {}),
      ...(command.stdin !== undefined ? { stdin: command.stdin } : {}),
      ...(command.signal !== undefined ? { signal: command.signal } : {}),
      ...(command.onStdoutChunk !== undefined ? { onStdoutChunk: command.onStdoutChunk } : {}),
      ...(command.onStderrChunk !== undefined ? { onStderrChunk: command.onStderrChunk } : {})
    });
    const combined = `${result.stdout}${result.stderr}`;
    const markerIndex = combined.lastIndexOf(marker);
    // Container-loss detection: a missing cwd marker means the inner `bash` never ran. If the docker
    // exec itself failed with a daemon "No such container" / "is not running" error, the harness has
    // destroyed the container (commonly after its own agent timeout). Latch it so the bridge stops.
    if (markerIndex === -1 && isContainerLostResult(result)) {
      this.containerLostDetected = true;
      return truncateSandboxCommandResult(this.redactProtectedOutput(result), this.maxOutputBytes);
    }
    if (markerIndex === -1) {
      return truncateSandboxCommandResult(this.redactProtectedOutput(result), this.maxOutputBytes);
    }
    const markerTail = combined.slice(markerIndex + marker.length);
    const newlineIndex = markerTail.indexOf("\n");
    const nextCwd = (newlineIndex === -1 ? markerTail : markerTail.slice(0, newlineIndex)).trim();
    if (nextCwd !== "") {
      this.cwd = nextCwd;
    }
    const stdoutBeforeMarker = result.stdout.includes(marker)
      ? result.stdout.slice(0, result.stdout.lastIndexOf(marker)).replace(/\n$/, "")
      : result.stdout;
    const stderrBeforeMarker = result.stderr.includes(marker)
      ? result.stderr.slice(0, result.stderr.lastIndexOf(marker)).replace(/\n$/, "")
      : result.stderr;
    return truncateSandboxCommandResult(this.redactProtectedOutput({
      ...result,
      stdout: stdoutBeforeMarker,
      stderr: stderrBeforeMarker
    }), this.maxOutputBytes);
  }

  async beginExecutedVerificationAttempt(
    options: SandboxExecutedVerificationAttemptOptions = {}
  ): Promise<SandboxExecutedVerificationAttempt> {
    throwIfVerificationAttemptAborted(options.signal);
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "source-container-verification-unsupported",
      this.verificationRequiresSourceServices
        ? "the attached source container requires external services and public-alpha verification never snapshots caller-owned containers"
        : "public-alpha verification never snapshots caller-owned containers because Docker cannot prove exclusive source-writer ownership"
    );
  }

  private redactProtectedOutput(result: SandboxCommandResult): SandboxCommandResult {
    if (this.integrityPolicy === undefined) {
      return result;
    }
    return {
      ...result,
      stdout: redactTerminalBenchBridgeProtectedOutput(result.stdout ?? "", this.integrityPolicy),
      stderr: redactTerminalBenchBridgeProtectedOutput(result.stderr ?? "", this.integrityPolicy)
    };
  }

  async readFile(filePath: string): Promise<string> {
    this.assertStaticIntegrityAllowed(`cat ${shellQuote(filePath)}`);
    const resolvedPath = await this.resolveSandboxPath(filePath);
    const result = await this.run({
      command: "cat",
      args: [resolvedPath],
      timeoutMs: this.internalOperationTimeoutMs(30_000)
    });
    if (result.exitCode !== 0) {
      throw new Error(`Docker read failed for ${filePath}: ${result.stderr}`);
    }
    return result.stdout;
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.assertStaticIntegrityAllowed(`cat > ${shellQuote(filePath)}`);
    const resolvedPath = await this.resolveSandboxPath(filePath);
    await this.assertEffectiveIntegrityAllowed(`cat > ${shellQuote(resolvedPath)}`);
    const result = await this.run({
      command: "bash",
      args: ["-lc", "mkdir -p \"$(dirname \"$OMEGA_PATH\")\" && cat > \"$OMEGA_PATH\""],
      env: { OMEGA_PATH: resolvedPath },
      stdin: content,
      timeoutMs: this.internalOperationTimeoutMs(30_000)
    });
    if (result.exitCode !== 0) {
      throw new Error(`Docker write failed for ${filePath}: ${result.stderr}`);
    }
  }

  async listFiles(dirPath: string): Promise<string[]> {
    this.assertStaticIntegrityAllowed(`ls ${shellQuote(dirPath)}`);
    const resolvedPath = await this.resolveSandboxPath(dirPath);
    const result = await this.run({
      command: "bash",
      args: ["-lc", "ls -1A -- \"$OMEGA_PATH\""],
      env: { OMEGA_PATH: resolvedPath },
      timeoutMs: this.internalOperationTimeoutMs(30_000)
    });
    if (result.exitCode !== 0) {
      throw new Error(`Docker list failed for ${dirPath}: ${result.stderr}`);
    }
    return result.stdout.split("\n").map((entry) => entry.trim()).filter(Boolean);
  }

  async readOnlyAssetTokens(): Promise<string[]> {
    if (this.readOnlyAssetPathTokens === undefined) {
      this.readOnlyAssetPathTokens = this.discoverReadOnlyAssets
        ? await this.discoverReadOnlyAssetPathTokens()
        : [];
    }
    return uniqueStrings([
      ...(this.integrityPolicy?.readOnlyAssetPathTokens ?? []),
      ...this.readOnlyAssetPathTokens
    ]);
  }

  private async resolveInitialCwd(signal?: AbortSignal): Promise<string> {
    const result = await runHostCommand({
      command: this.dockerExecutable,
      args: ["inspect", "--format", "{{.Config.WorkingDir}}", this.containerName],
      timeoutMs: this.internalOperationTimeoutMs(30_000),
      ...(signal !== undefined ? { signal } : {})
    });
    throwIfVerificationAttemptAborted(signal);
    const cwd = result.stdout.trim();
    return cwd || this.fallbackCwd;
  }

  private async ensureCwd(signal?: AbortSignal): Promise<void> {
    if (this.cwd === undefined) {
      this.cwd = await this.resolveInitialCwd(signal);
    }
    this.rootCwd ??= this.cwd;
  }

  private resolveCommandCwd(cwd: string | undefined): string {
    if (cwd === undefined || cwd === ".") {
      return this.cwd ?? this.fallbackCwd;
    }
    if (cwd.startsWith("/")) {
      return path.posix.normalize(cwd);
    }
    return path.posix.normalize(path.posix.join(this.rootCwd ?? this.fallbackCwd, cwd));
  }

  private internalOperationTimeoutMs(defaultTimeoutMs: number): number {
    return Math.min(this.lifecycleTimeoutMs, defaultTimeoutMs);
  }

  private verificationAttemptTimeoutMs(): number {
    return this.lifecycleTimeoutMs;
  }

  private async resolveSandboxPath(inputPath: string): Promise<string> {
    await this.ensureCwd();
    if (inputPath.startsWith("/")) {
      return path.posix.normalize(inputPath);
    }
    return path.posix.normalize(path.posix.join(this.rootCwd ?? this.fallbackCwd, inputPath));
  }

  private assertStaticIntegrityAllowed(commandText: string): void {
    const violation = this.staticIntegrityViolation(commandText);
    if (violation !== undefined) {
      const blockedViolation = blockedBeforeExecution(violation);
      this.integrityViolations.push(blockedViolation);
      throw new Error(`bridge: blocked command by Terminal-Bench integrity policy: ${blockedViolation.reason}`);
    }
  }

  private staticIntegrityViolation(commandText: string): TerminalBenchBridgeIntegrityViolation | undefined {
    const violation = this.integrityPolicy !== undefined
      ? terminalBenchBridgeCommandIntegrityViolation(commandText, this.integrityPolicy)
      : undefined;
    return violation;
  }

  private async assertEffectiveIntegrityAllowed(commandText: string): Promise<void> {
    const violation = await this.effectiveIntegrityViolation(commandText);
    if (violation !== undefined) {
      const blockedViolation = blockedBeforeExecution(violation);
      this.integrityViolations.push(blockedViolation);
      throw new Error(`bridge: blocked command by Terminal-Bench integrity policy: ${blockedViolation.reason}`);
    }
  }

  private async effectiveIntegrityViolation(commandText: string): Promise<TerminalBenchBridgeIntegrityViolation | undefined> {
    const policy = await this.effectiveIntegrityPolicy();
    return policy !== undefined
      ? terminalBenchBridgeCommandIntegrityViolation(commandText, policy)
      : undefined;
  }

  private async effectiveIntegrityPolicy(): Promise<TerminalBenchBridgeIntegrityPolicy | undefined> {
    if (this.integrityPolicy === undefined) {
      return undefined;
    }
    if (!this.discoverReadOnlyAssets) {
      return this.integrityPolicy;
    }
    if (this.readOnlyAssetPathTokens === undefined) {
      this.readOnlyAssetPathTokens = await this.discoverReadOnlyAssetPathTokens();
    }
    return {
      ...this.integrityPolicy,
      readOnlyAssetPathTokens: [
        ...(this.integrityPolicy.readOnlyAssetPathTokens ?? []),
        ...this.readOnlyAssetPathTokens
      ]
    };
  }

  private async discoverReadOnlyAssetPathTokens(): Promise<string[]> {
    await this.ensureCwd();
    const roots = this.readOnlyAssetRoots ?? [this.rootCwd ?? this.fallbackCwd];
    const paths: string[] = [];
    for (const root of roots) {
      const script = [
        `root=${shellQuote(root)}`,
        "if [ -d \"$root\" ]; then find \"$root\" -maxdepth 4 -type f -print; fi"
      ].join("; ");
      const result = await runHostCommand({
        command: this.dockerExecutable,
        args: ["exec", "-i", this.containerName, "bash", "-lc", script],
        timeoutMs: this.internalOperationTimeoutMs(30_000)
      });
      if (result.exitCode === 0) {
        paths.push(...result.stdout.split("\n").map((entry) => entry.trim()).filter(Boolean));
      }
    }
    return terminalBenchBridgeReadOnlyAssetTokensFromPaths(paths, this.readOnlyAssetExtensions);
  }
}

class TerminalBenchDockerOperationLifecycle {
  private revoked = false;
  private activeOperations = 0;
  private drainPromise: Promise<void> | undefined;
  private resolveDrain: (() => void) | undefined;
  private readonly abortController = new AbortController();

  withLease<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.revoked) {
      return Promise.reject(new Error("Terminal-Bench Docker workspace has been disposed"));
    }
    this.activeOperations += 1;
    let pending: Promise<T>;
    try {
      pending = operation(this.abortController.signal);
    } catch (error) {
      this.releaseLease();
      return Promise.reject(error);
    }
    return pending.finally(() => this.releaseLease());
  }

  revokeAndDrain(): Promise<void> {
    this.revoked = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error("Terminal-Bench Docker workspace disposal requested"));
    }
    if (this.activeOperations === 0) {
      return Promise.resolve();
    }
    this.drainPromise ??= new Promise<void>((resolve) => {
      this.resolveDrain = resolve;
    });
    return this.drainPromise;
  }

  private releaseLease(): void {
    this.activeOperations -= 1;
    if (this.revoked && this.activeOperations === 0) {
      this.resolveDrain?.();
      this.resolveDrain = undefined;
    }
  }
}

export class TerminalBenchDockerWorkspace implements Sandbox {
  readonly mode = "docker" as const;
  readonly image: string;
  readonly containerName: string;
  readonly containerWorkdir: string;
  readonly workspaceMode: TerminalBenchDockerWorkspaceMode;
  readonly composeProject: string | undefined;
  readonly composeService: string | undefined;
  private readonly lifecycle = new TerminalBenchDockerOperationLifecycle();
  private readonly lifecycleTimeoutMs: number;
  private started = false;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;
  private containerId: string | undefined;
  private ambiguousCreate = false;

  private constructor(
    readonly task: TerminalBenchTask,
    private readonly plan: TerminalBenchDockerWorkspacePlan,
    private readonly options: TerminalBenchDockerWorkspaceOptions
  ) {
    this.image = plan.image ?? defaultTerminalBenchDockerImage(task.id);
    this.containerName = plan.containerName;
    this.containerWorkdir = plan.containerWorkdir;
    this.workspaceMode = plan.mode;
    this.composeProject = plan.composeProject;
    this.composeService = plan.composeService;
    this.lifecycleTimeoutMs = terminalBenchDockerBoundedLifecycleTimeoutMs(
      options.startupTimeoutMs,
      60_000,
      "Docker workspace lifecycle timeout"
    );
  }

  static async create(task: TerminalBenchTask, options: TerminalBenchDockerWorkspaceOptions = {}): Promise<TerminalBenchDockerWorkspace> {
    assertTerminalBenchDockerPublicAlphaOptions(task, options);
    const plan = createTerminalBenchDockerPublicAlphaRuntimePlan(task, options);
    assertTerminalBenchDockerPublicAlphaPlan(plan, options);
    const lifecycleTimeoutMs = terminalBenchDockerBoundedLifecycleTimeoutMs(
      options.startupTimeoutMs,
      60_000,
      "Docker workspace lifecycle timeout"
    );
    await recoverTerminalBenchDockerFailedStarts(lifecycleTimeoutMs);
    reserveTerminalBenchDockerFailedStartRecovery(plan);

    let workspace: TerminalBenchDockerWorkspace;
    try {
      workspace = new TerminalBenchDockerWorkspace(task, plan, options);
    } catch (error) {
      releaseTerminalBenchDockerFailedStartRecoveryReservation(plan);
      throw error;
    }

    try {
      await workspace.start();
      releaseTerminalBenchDockerFailedStartRecoveryReservation(plan);
      return workspace;
    } catch (error) {
      try {
        await workspace.dispose();
      } catch (cleanupError) {
        if (workspace.containerId !== undefined) {
          retainTerminalBenchDockerFailedStartRecovery(plan, workspace.containerId);
        } else {
          releaseTerminalBenchDockerFailedStartRecoveryReservation(plan);
        }
        throw withTerminalBenchDockerVerificationCleanupFailures(error, [
          `workspace cleanup: ${errorMessage(cleanupError)}`
        ]);
      }
      releaseTerminalBenchDockerFailedStartRecoveryReservation(plan);
      throw error;
    }
  }

  async buildImage(): Promise<void> {
    this.assertUsable("build");
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "workspace-shape-unsupported",
      "public-alpha Docker workspaces require an explicit prebuilt image"
    );
  }

  async start(): Promise<void> {
    this.assertUsable("start");
    if (this.started) {
      return;
    }

    const timeoutMs = this.lifecycleTimeoutMs;
    // task.taskDir is private grader input and may contain solutions or hidden
    // tests. The public-alpha agent workspace comes only from the pinned image.
    const image = await inspectTerminalBenchDockerDirectImage(this.image, timeoutMs);
    if (Object.keys(image.volumes).length > 0) {
      throw new TerminalBenchDockerVerificationInconclusiveError(
        "image-declares-volumes",
        `prebuilt image ${this.image} declares Docker volumes: ${Object.keys(image.volumes).join(", ")}`
      );
    }

    const collision = await inspectTerminalBenchDockerContainerId(this.containerName, timeoutMs);
    if (collision !== undefined) {
      throw new Error(`refusing to replace existing Docker container ${this.containerName} (${collision})`);
    }

    const createResult = await runHostCommand({
      command: "docker",
      args: terminalBenchDockerDirectCreateArgs(this.plan, image.id),
      timeoutMs
    });
    const createdId = parseTerminalBenchDockerContainerId(createResult.stdout);
    if (createdId !== undefined) {
      this.containerId = createdId;
    }
    this.ambiguousCreate = dockerCommandCompletionIsAmbiguous(createResult) ||
      (createResult.exitCode === 0 && createdId === undefined);
    if (!dockerCommandSucceeded(createResult) || createdId === undefined) {
      throw terminalBenchDockerStageError("create", createResult, createdId === undefined ? "Docker did not return a full immutable container ID" : undefined);
    }

    const inspection = await inspectTerminalBenchDockerDirectContainer(createdId, timeoutMs);
    assertTerminalBenchDockerDirectContainerIsSafe(inspection, this.plan, image.id);

    const startResult = await runHostCommand({
      command: "docker",
      args: ["start", createdId],
      timeoutMs
    });
    if (!dockerCommandSucceeded(startResult)) {
      throw terminalBenchDockerStageError("start", startResult);
    }

    this.ambiguousCreate = false;
    this.started = true;
  }

  run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    return this.lifecycle.withLease((lifecycleSignal) => {
      this.assertUsable("run commands in");
      const containerId = this.containerId;
      if (!this.started || containerId === undefined) {
        throw new Error(`Terminal-Bench Docker workspace is not started: ${this.containerName}`);
      }
      const cwd = resolveContainerPath(this.containerWorkdir, command.cwd ?? ".");
      const agentExecTimeoutMs = terminalBenchDockerAgentExecTimeoutMs(command.timeoutMs);
      const signal = terminalBenchDockerCombinedAbortSignal(command.signal, lifecycleSignal);
      return runHostCommand({
        command: "docker",
        args: [
          "exec",
          "-i",
          "-w",
          cwd,
          ...envArgs(command.env),
          containerId,
          command.command,
          ...(command.args ?? [])
        ],
        ...(agentExecTimeoutMs !== undefined ? { timeoutMs: agentExecTimeoutMs } : {}),
        ...(command.stdin !== undefined ? { stdin: command.stdin } : {}),
        signal,
        ...(command.onStdoutChunk !== undefined ? { onStdoutChunk: command.onStdoutChunk } : {}),
        ...(command.onStderrChunk !== undefined ? { onStderrChunk: command.onStderrChunk } : {})
      });
    });
  }

  async readFile(filePath: string): Promise<string> {
    const result = await this.run({ command: "cat", args: [this.resolveContainerPath(filePath)], timeoutMs: 30_000 });
    if (result.exitCode !== 0) {
      throw new Error(`Docker read failed for ${filePath}: ${result.stderr}`);
    }
    return result.stdout;
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    const result = await this.run({
      command: "bash",
      args: ["-lc", "mkdir -p \"$(dirname \"$OMEGA_PATH\")\" && cat > \"$OMEGA_PATH\""],
      env: { OMEGA_PATH: this.resolveContainerPath(filePath) },
      stdin: content,
      timeoutMs: 30_000
    });
    if (result.exitCode !== 0) {
      throw new Error(`Docker write failed for ${filePath}: ${result.stderr}`);
    }
  }

  async listFiles(dirPath: string): Promise<string[]> {
    const result = await this.run({
      command: "bash",
      args: ["-lc", "ls -1A -- \"$OMEGA_PATH\""],
      env: { OMEGA_PATH: this.resolveContainerPath(dirPath) },
      timeoutMs: 30_000
    });
    if (result.exitCode !== 0) {
      throw new Error(`Docker list failed for ${dirPath}: ${result.stderr}`);
    }
    return result.stdout.split("\n").map((entry) => entry.trim()).filter(Boolean);
  }

  async beginExecutedVerificationAttempt(
    options: SandboxExecutedVerificationAttemptOptions = {}
  ): Promise<SandboxExecutedVerificationAttempt> {
    throwIfVerificationAttemptAborted(options.signal);
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "source-container-verification-unsupported",
      "public-alpha verification never snapshots a managed source container because Docker cannot prove exclusive source-writer ownership"
    );
  }

  dispose(): Promise<void> {
    if (this.disposed) {
      return this.disposePromise ?? Promise.resolve();
    }
    if (this.disposePromise === undefined) {
      const pending = this.revokeDrainAndDisposeWorkspaceResources();
      this.disposePromise = pending;
      void pending.then(
        () => {
          this.started = false;
          this.disposed = true;
          this.containerId = undefined;
          this.ambiguousCreate = false;
        },
        () => {
          if (this.disposePromise === pending) {
            this.disposePromise = undefined;
          }
        }
      );
    }
    return this.disposePromise;
  }

  private async revokeDrainAndDisposeWorkspaceResources(): Promise<void> {
    const failures: string[] = [];
    const drain = this.lifecycle.revokeAndDrain();
    try {
      await terminalBenchDockerAwaitBounded(
        drain,
        this.lifecycleTimeoutMs,
        `active Docker agent operations did not drain for ${this.containerName}`
      );
    } catch (error) {
      failures.push(errorMessage(error));
    }

    try {
      await this.disposeWorkspaceResources();
    } catch (error) {
      failures.push(errorMessage(error));
    }

    if (failures.length > 0) {
      throw new Error(`unable to dispose Terminal-Bench Docker workspace:\n${failures.join("\n")}`);
    }
  }

  private async disposeWorkspaceResources(): Promise<void> {
    const failures: string[] = [];
    const timeoutMs = this.lifecycleTimeoutMs;
    try {
      if (this.containerId !== undefined) {
        await removeTerminalBenchDockerDirectContainer(this.containerId, timeoutMs);
      } else if (this.ambiguousCreate) {
        const reapedId = await reapTerminalBenchDockerAmbiguousCreate(this.plan, timeoutMs);
        await removeTerminalBenchDockerDirectContainer(reapedId, timeoutMs);
      }
    } catch (error) {
      failures.push(errorMessage(error));
    }

    if (failures.length > 0) {
      throw new Error(`unable to dispose Terminal-Bench Docker workspace:\n${failures.join("\n")}`);
    }
  }

  private assertUsable(operation: string): void {
    if (this.disposed || this.disposePromise !== undefined) {
      throw new Error(`cannot ${operation} disposed Terminal-Bench Docker workspace ${this.containerName}`);
    }
  }

  private resolveContainerPath(inputPath: string): string {
    return resolveContainerPath(this.containerWorkdir, inputPath);
  }
}

interface TerminalBenchDockerDirectImageInspection {
  readonly id: string;
  readonly volumes: Readonly<Record<string, unknown>>;
}

interface TerminalBenchDockerDirectContainerInspection {
  readonly id: string;
  readonly imageId: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly hostConfig: Readonly<Record<string, unknown>>;
  readonly mounts: readonly unknown[];
}

function assertTerminalBenchDockerPublicAlphaPlan(
  plan: TerminalBenchDockerWorkspacePlan,
  options: TerminalBenchDockerWorkspaceOptions
): void {
  const unsupported = (detail: string): never => {
    throw new TerminalBenchDockerVerificationInconclusiveError("workspace-shape-unsupported", detail);
  };
  if (plan.mode !== "container") unsupported("Docker Compose workspaces are unsupported in public alpha");
  if (options.image === undefined && options.imageTag === undefined) unsupported("an explicit prebuilt image is required");
  if (plan.build) unsupported("Docker image builds are unsupported; use an explicit prebuilt image");
  if (plan.removeImageOnDispose) unsupported("automatic Docker image deletion is unsupported");
  if (plan.network !== "none") unsupported("the direct container must use Docker network mode none");
  if (plan.containerWorkdir !== "/app") unsupported("the direct container workdir must be canonical /app");
  if (plan.image === undefined) unsupported("the direct container plan omitted its prebuilt image");
}

function assertTerminalBenchDockerPublicAlphaOptions(
  task: TerminalBenchTask,
  options: TerminalBenchDockerWorkspaceOptions
): void {
  const unsupported = (detail: string): never => {
    throw new TerminalBenchDockerVerificationInconclusiveError("workspace-shape-unsupported", detail);
  };
  const hasComposeOptions = options.compose === true ||
    options.composeFile !== undefined ||
    options.composeProjectDirectory !== undefined ||
    options.composeProject !== undefined ||
    options.composeService !== undefined ||
    options.composeDependencyServices !== undefined ||
    options.composeWaitForDependencies !== undefined ||
    options.composeWaitTimeoutSec !== undefined;
  const wouldInferCompose = options.compose !== false &&
    task.paths.dockerCompose !== undefined &&
    options.image === undefined &&
    options.imageTag === undefined;
  if (hasComposeOptions || wouldInferCompose) {
    unsupported("Docker Compose workspaces are unsupported in public alpha");
  }
  if (options.image === undefined && options.imageTag === undefined) {
    unsupported("an explicit prebuilt image is required; source Docker builds are unsupported");
  }
  if (options.build === true || options.dockerfile !== undefined) {
    unsupported("Docker image builds and caller-provided build contexts are unsupported");
  }
  if (options.removeImageOnDispose === true) unsupported("automatic Docker image deletion is unsupported");
  if (options.network !== undefined && options.network !== "none") {
    unsupported("the direct container must use Docker network mode none");
  }
  if (options.containerWorkdir !== undefined && options.containerWorkdir !== "/app") {
    unsupported("the direct container workdir must be canonical /app");
  }
}

async function inspectTerminalBenchDockerDirectImage(
  image: string,
  timeoutMs: number
): Promise<TerminalBenchDockerDirectImageInspection> {
  const result = await runHostCommand({
    command: "docker",
    args: ["image", "inspect", "--format", "{{json .}}", image],
    timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs)
  });
  if (!dockerCommandSucceeded(result)) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 600);
    // GATE-CT-001 — `docker image inspect` is a LOCAL lookup, so "no such image" means the image is
    // not in the host's cache. That is a prerequisite the operator can satisfy, and naming it is the
    // difference between a dead end and a next step. Nothing is pulled here on the operator's behalf:
    // an implicit pull would be an unannounced network fetch of an unpinned image.
    if (/no such image/i.test(detail)) {
      throw new Error(
        `prebuilt Docker image ${image} is not present in the local image cache: ${detail}. ` +
        `Pull it first with 'docker pull ${image}'. This command never pulls or builds implicitly.`
      );
    }
    throw new Error(`cannot inspect prebuilt Docker image ${image}: ${detail}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout.trim());
  } catch (error) {
    throw new Error(`prebuilt Docker image inspection returned invalid JSON: ${errorMessage(error)}`);
  }
  const inspected = objectRecord(value);
  const config = objectRecord(inspected?.Config);
  const id = inspected?.Id;
  const volumes = config?.Volumes;
  if (typeof id !== "string" || !/^sha256:[0-9a-f]{64}$/.test(id)) {
    throw new Error(`prebuilt Docker image ${image} did not expose a full immutable image ID`);
  }
  if (config === undefined) {
    throw new Error(`prebuilt Docker image ${image} omitted its Config object`);
  }
  if (volumes !== undefined && volumes !== null && (typeof volumes !== "object" || Array.isArray(volumes))) {
    throw new Error(`prebuilt Docker image ${image} returned an invalid Config.Volumes value`);
  }
  return { id, volumes: volumes === undefined || volumes === null ? {} : volumes as Record<string, unknown> };
}

async function inspectTerminalBenchDockerContainerId(reference: string, timeoutMs: number): Promise<string | undefined> {
  dockerPositionalIdentifier(reference, "container reference");
  const result = await runHostCommand({
    command: "docker",
    args: ["container", "inspect", "--format", "{{json .Id}}", reference],
    timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs)
  });
  if (dockerCommandSucceeded(result)) {
    let id: unknown;
    try {
      id = JSON.parse(result.stdout.trim());
    } catch (error) {
      throw new Error(`Docker container inspection returned invalid JSON for ${reference}: ${errorMessage(error)}`);
    }
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
      throw new Error(`Docker container inspection omitted a full immutable ID for ${reference}`);
    }
    return id;
  }
  if (isDockerResourceAlreadyAbsent(result)) {
    return undefined;
  }
  throw new Error(`cannot inspect Docker container ${reference}: ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
}

function parseTerminalBenchDockerContainerId(stdout: string): string | undefined {
  const value = stdout.trim();
  return /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}

function terminalBenchDockerDirectCreateArgs(plan: TerminalBenchDockerWorkspacePlan, imageId: string): string[] {
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) {
    throw new Error("refusing to create a Docker container from a mutable or partial image reference");
  }
  return [
    "create",
    "--name",
    plan.containerName,
    ...dockerLabelArgs(terminalBenchDockerWorkspaceLabels(plan)),
    "--network",
    "none",
    "--workdir",
    "/app",
    "--entrypoint",
    "sleep",
    "--no-healthcheck",
    imageId,
    "infinity"
  ];
}

async function inspectTerminalBenchDockerDirectContainer(
  containerId: string,
  timeoutMs: number
): Promise<TerminalBenchDockerDirectContainerInspection> {
  const result = await runHostCommand({
    command: "docker",
    args: ["container", "inspect", "--format", "{{json .}}", containerId],
    timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs)
  });
  if (!dockerCommandSucceeded(result)) {
    throw new Error(`cannot inspect created Docker container ${containerId}: ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout.trim());
  } catch (error) {
    throw new Error(`created Docker container inspection returned invalid JSON: ${errorMessage(error)}`);
  }
  const inspection = objectRecord(value);
  const config = objectRecord(inspection?.Config);
  const hostConfig = objectRecord(inspection?.HostConfig);
  if (
    inspection === undefined || config === undefined || hostConfig === undefined ||
    typeof inspection.Id !== "string" || typeof inspection.Image !== "string" || !Array.isArray(inspection.Mounts)
  ) {
    throw new Error("created Docker container inspection omitted required configuration");
  }
  return {
    id: inspection.Id,
    imageId: inspection.Image,
    config,
    hostConfig,
    mounts: inspection.Mounts
  };
}

function assertTerminalBenchDockerDirectContainerIsSafe(
  inspection: TerminalBenchDockerDirectContainerInspection,
  plan: TerminalBenchDockerWorkspacePlan,
  imageId: string
): void {
  if (inspection.id !== parseTerminalBenchDockerContainerId(inspection.id) || inspection.imageId !== imageId) {
    throw new Error("created Docker container identity or pinned image identity changed before start");
  }
  assertTerminalBenchDockerResourceLabels(
    stringRecord(inspection.config.Labels),
    terminalBenchDockerWorkspaceLabels(plan),
    `container ${inspection.id}`
  );
  if (inspection.config.WorkingDir !== "/app") throw new Error("created Docker container workdir is not /app");
  if (!sameStringArray(inspection.config.Entrypoint, ["sleep"])) throw new Error("created Docker container entrypoint changed");
  if (!sameStringArray(inspection.config.Cmd, ["infinity"])) throw new Error("created Docker container command changed");
  const healthcheck = objectRecord(inspection.config.Healthcheck);
  if (healthcheck !== undefined && !sameStringArray(healthcheck.Test, ["NONE"])) {
    throw new Error("created Docker container retained an image healthcheck");
  }
  if (!dockerSettingIsInactive(inspection.config.Volumes) || inspection.mounts.length > 0) {
    throw new Error("created Docker container unexpectedly has Docker volumes or mounts");
  }

  const host = inspection.hostConfig;
  if (host.NetworkMode !== "none") throw new Error("created Docker container network mode is not none");
  if (host.Privileged !== false) throw new Error("created Docker container is privileged");
  for (const key of [
    "Binds", "Mounts", "Devices", "DeviceRequests", "DeviceCgroupRules", "CapAdd", "CapDrop",
    "SecurityOpt", "VolumesFrom", "Links", "ExtraHosts", "GroupAdd", "Dns", "DnsOptions",
    "DnsSearch", "PortBindings", "Tmpfs", "StorageOpt", "Sysctls", "Ulimits"
  ]) {
    if (!dockerSettingIsInactive(host[key])) {
      throw new Error(`created Docker container has unsupported HostConfig.${key}`);
    }
  }
  for (const key of ["PidMode", "UTSMode", "UsernsMode", "CgroupParent", "Isolation"]) {
    if (host[key] !== "" && host[key] !== undefined) {
      throw new Error(`created Docker container shares or overrides HostConfig.${key}`);
    }
  }
  if (host.IpcMode !== "" && host.IpcMode !== "private" && host.IpcMode !== undefined) {
    throw new Error("created Docker container shares an IPC namespace");
  }
  if (host.CgroupnsMode !== "" && host.CgroupnsMode !== "private" && host.CgroupnsMode !== undefined) {
    throw new Error("created Docker container shares a cgroup namespace");
  }
  if (![undefined, "", "runc", "io.containerd.runc.v2"].includes(host.Runtime as string | undefined)) {
    throw new Error("created Docker container uses a non-allowlisted runtime");
  }
  for (const key of ["PublishAllPorts", "AutoRemove", "ReadonlyRootfs", "OomKillDisable", "Init"]) {
    if (!dockerSettingIsInactive(host[key])) {
      throw new Error(`created Docker container enables unsupported HostConfig.${key}`);
    }
  }

  const restartPolicy = objectRecord(host.RestartPolicy);
  if (restartPolicy !== undefined && (
    ![undefined, "", "no"].includes(restartPolicy.Name as string | undefined) ||
    ![undefined, 0].includes(restartPolicy.MaximumRetryCount as number | undefined)
  )) {
    throw new Error("created Docker container has a restart policy");
  }
  const logConfig = objectRecord(host.LogConfig);
  if (logConfig !== undefined && (
    ![undefined, "", "json-file", "local"].includes(logConfig.Type as string | undefined) ||
    !dockerSettingIsInactive(logConfig.Config)
  )) {
    throw new Error("created Docker container has a non-default log driver");
  }

  const activeAllowedKeys = new Set([
    "NetworkMode", "LogConfig", "RestartPolicy", "ConsoleSize", "CgroupnsMode", "IpcMode",
    "ShmSize", "Runtime", "MaskedPaths", "ReadonlyPaths"
  ]);
  for (const [key, value] of Object.entries(host)) {
    if (!activeAllowedKeys.has(key) && !dockerSettingIsInactive(value)) {
      throw new Error(`created Docker container has non-allowlisted HostConfig.${key}`);
    }
  }
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sameStringArray(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value) && value.length === expected.length &&
    value.every((entry, index) => entry === expected[index]);
}

function dockerSettingIsInactive(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  const record = objectRecord(value);
  return record !== undefined && Object.keys(record).length === 0;
}

function terminalBenchDockerStageError(stage: string, result: SandboxCommandResult, detail?: string): Error {
  const status = result.cancelled ? "cancelled" : result.timedOut ? "timed out" : `failed with exit code ${result.exitCode}`;
  const output = (result.stderr || result.stdout).trim().slice(0, 600);
  return new Error(
    `Docker ${stage} ${status}` +
    (detail !== undefined ? `: ${detail}` : "") +
    (output !== "" ? `\n${output}` : "")
  );
}

async function removeTerminalBenchDockerDirectContainer(containerId: string, timeoutMs: number): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(containerId)) {
    throw new Error("refusing to remove a Docker container without a full immutable ID");
  }
  const operationTimeoutMs = timeoutMs > 0 ? timeoutMs : 1_000;
  const deadline = Date.now() + Math.max(operationTimeoutMs + 500, 1_000);
  let lastFailure: string | undefined;
  for (let attempt = 1; attempt <= TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS && Date.now() <= deadline; attempt += 1) {
    const result = await runHostCommand({
      command: "docker",
      args: ["rm", "-f", containerId],
      timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs)
    });
    if (!dockerCommandSucceeded(result) && !isDockerResourceAlreadyAbsent(result)) {
      lastFailure = (result.stderr || result.stdout || "cleanup failed").trim().slice(0, 600);
    }
    const current = await inspectTerminalBenchDockerContainerId(containerId, timeoutMs);
    if (current === undefined) {
      return;
    }
    if (current !== containerId) {
      throw new Error(`Docker container identity changed while disposing ${containerId}`);
    }
    await terminalBenchDockerConvergenceBackoff(deadline, attempt);
  }
  throw new Error(
    `unable to verify Docker container ${containerId} is absent after at most ` +
    `${TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS} cleanup attempts` +
    (lastFailure ? `: ${lastFailure}` : "")
  );
}

async function reapTerminalBenchDockerAmbiguousCreate(
  plan: TerminalBenchDockerWorkspacePlan,
  timeoutMs: number
): Promise<string> {
  const deadline = Date.now() + terminalBenchDockerAmbiguousOperationQuietMs(timeoutMs);
  for (let attempt = 1; attempt <= TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS && Date.now() <= deadline; attempt += 1) {
    const candidate = await inspectTerminalBenchDockerResource("container", plan.containerName, timeoutMs);
    if (candidate !== undefined) {
      assertTerminalBenchDockerResourceLabels(
        candidate.labels,
        terminalBenchDockerWorkspaceLabels(plan),
        `container ${plan.containerName}`
      );
      if (!/^[0-9a-f]{64}$/.test(candidate.id)) {
        throw new Error(`ambiguous Docker create returned a partial container identity for ${plan.containerName}`);
      }
      return candidate.id;
    }
    await terminalBenchDockerConvergenceBackoff(deadline, attempt);
  }
  throw new Error(
    `Docker create outcome for ${plan.containerName} remains ambiguous after at most ` +
    `${TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS} inspections; finite name absence cannot prove that no late daemon resource exists`
  );
}

export async function createTerminalBenchDockerWorkspacePlan(
  task: TerminalBenchTask,
  options: TerminalBenchDockerWorkspaceOptions = {}
): Promise<TerminalBenchDockerWorkspacePlan> {
  assertTerminalBenchDockerPublicAlphaOptions(task, options);
  // GATE-CT-001 — this refusal is correct and permanent for public alpha, but it used to stop at the
  // diagnosis. An operator who ran the documented command deserves the next step as well.
  throw new TerminalBenchDockerVerificationInconclusiveError(
    "workspace-shape-unsupported",
    "the legacy daemon-free workspace planner is disabled because it cannot resolve immutable Docker resource identities. " +
    "A plan printed without the daemon cannot name the image ID and container ID the run would really use. " +
    "Use `omega bench docker-smoke --image <image>`, which resolves those identities against the running daemon"
  );
}

function createTerminalBenchDockerPublicAlphaRuntimePlan(
  task: TerminalBenchTask,
  options: TerminalBenchDockerWorkspaceOptions
): TerminalBenchDockerWorkspacePlan {
  const explicitImage = options.image !== undefined
    ? dockerPositionalIdentifier(options.image, "image")
    : dockerPositionalIdentifier(options.imageTag!, "image tag");
  const containerName = dockerPositionalIdentifier(
    options.containerName ?? dockerSafeName(`omega-tbench-${task.id}-${createId("ctr").replace(/_/g, "-")}`),
    "container name"
  );
  const ownershipToken = randomUUID();
  return {
    mode: "container",
    taskId: task.id,
    ownershipToken,
    containerName,
    containerWorkdir: "/app",
    network: "none",
    build: false,
    removeImageOnDispose: false,
    composeWaitForDependencies: false,
    image: explicitImage
  };
}

export function terminalBenchDockerWorkspaceBuildCommand(plan: TerminalBenchDockerWorkspacePlan): TerminalBenchDockerWorkspaceCommandPlan {
  void plan;
  throw new TerminalBenchDockerVerificationInconclusiveError(
    "workspace-shape-unsupported",
    "the legacy static build planner is disabled because public-alpha workspaces never build from caller-controlled context"
  );
}

export function terminalBenchDockerWorkspaceDependencyStartCommand(
  plan: TerminalBenchDockerWorkspacePlan
): TerminalBenchDockerWorkspaceCommandPlan | undefined {
  void plan;
  throw new TerminalBenchDockerVerificationInconclusiveError(
    "workspace-shape-unsupported",
    "the legacy static dependency planner is disabled because Docker Compose is unsupported in public alpha"
  );
}

export function terminalBenchDockerWorkspaceStartCommand(
  plan: TerminalBenchDockerWorkspacePlan,
  _taskDir: string
): TerminalBenchDockerWorkspaceCommandPlan {
  void plan;
  void _taskDir;
  throw new TerminalBenchDockerVerificationInconclusiveError(
    "workspace-shape-unsupported",
    "the legacy static start planner cannot resolve an immutable image ID or capture a daemon-assigned container ID"
  );
}

export function terminalBenchDockerWorkspaceExecCommand(
  plan: TerminalBenchDockerWorkspacePlan,
  command: SandboxRunCommand
): TerminalBenchDockerWorkspaceCommandPlan {
  void plan;
  void command;
  throw new TerminalBenchDockerVerificationInconclusiveError(
    "workspace-shape-unsupported",
    "the legacy static exec planner is disabled because it addresses containers by mutable name"
  );
}

export function terminalBenchDockerWorkspaceDisposeCommand(
  plan: TerminalBenchDockerWorkspacePlan
): TerminalBenchDockerWorkspaceCommandPlan | undefined {
  return terminalBenchDockerWorkspaceDisposeCommands(plan)[0];
}

export function terminalBenchDockerWorkspaceDisposeCommands(
  plan: TerminalBenchDockerWorkspacePlan
): readonly TerminalBenchDockerWorkspaceCommandPlan[] {
  assertTerminalBenchDockerWorkspacePlanIdentifiers(plan);
  // Safe disposal requires daemon inspection, ownership-label verification,
  // and deletion by the captured immutable identity. No static name-based
  // command can preserve that contract.
  return [];
}

/**
 * Creates the Docker command sequence for a disposable executed-spec verifier.
 * The source is used only as the snapshot/copy source; all subsequent writes
 * target a separate container created from the snapshot image.
 */
export function terminalBenchDockerVerificationAttemptCommandPlan(
  _plan: TerminalBenchDockerVerificationAttemptPlan
): TerminalBenchDockerVerificationAttemptCommandPlan {
  assertTerminalBenchDockerVerificationPlanIdentifiers(_plan);
  throw new TerminalBenchDockerVerificationInconclusiveError(
    "source-container-verification-unsupported",
    "public-alpha verification does not generate source-container clone commands"
  );
}

interface CreateTerminalBenchDockerVerificationAttemptOptions {
  readonly sourceContainerName: string;
  readonly sourceContainerId: string;
  readonly workspaceRoot: string;
  readonly sourceInitiallyPaused: boolean;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly createSandbox: (containerName: string) => Sandbox;
}

class TerminalBenchDockerVerificationAttemptLifecycle {
  private revoked = false;
  private activeOperations = 0;
  private drainPromise: Promise<void> | undefined;
  private resolveDrain: (() => void) | undefined;
  private readonly abortController = new AbortController();

  withLease<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.revoked) {
      return Promise.reject(new Error("executed verification attempt has been disposed"));
    }
    this.activeOperations += 1;
    let pending: Promise<T>;
    try {
      pending = operation(this.abortController.signal);
    } catch (error) {
      this.releaseLease();
      return Promise.reject(error);
    }
    return pending.finally(() => this.releaseLease());
  }

  revokeAndDrain(): Promise<void> {
    this.revoked = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error("executed verification attempt disposal requested"));
    }
    if (this.activeOperations === 0) {
      return Promise.resolve();
    }
    if (this.drainPromise === undefined) {
      this.drainPromise = new Promise<void>((resolve) => {
        this.resolveDrain = resolve;
      });
    }
    return this.drainPromise;
  }

  private releaseLease(): void {
    this.activeOperations -= 1;
    if (this.revoked && this.activeOperations === 0) {
      this.resolveDrain?.();
      this.resolveDrain = undefined;
    }
  }
}

class TerminalBenchDockerVerificationAttemptSandbox implements Sandbox {
  constructor(
    private readonly inner: Sandbox,
    private readonly lifecycle: TerminalBenchDockerVerificationAttemptLifecycle
  ) {}

  get mode(): Sandbox["mode"] {
    return this.inner.mode;
  }

  get containerName(): string {
    const containerName = (this.inner as { readonly containerName?: unknown }).containerName;
    if (typeof containerName !== "string") {
      throw new Error("executed verification sandbox does not expose a Docker container name");
    }
    return containerName;
  }

  run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    return this.lifecycle.withLease((lifecycleSignal) => this.inner.run({
      ...command,
      signal: terminalBenchDockerCombinedAbortSignal(command.signal, lifecycleSignal)
    }));
  }

  readFile(filePath: string): Promise<string> {
    return this.lifecycle.withLease(() => this.inner.readFile(filePath));
  }

  writeFile(filePath: string, content: string): Promise<void> {
    return this.lifecycle.withLease(() => this.inner.writeFile(filePath, content));
  }

  listFiles(dirPath: string): Promise<string[]> {
    return this.lifecycle.withLease(() => this.inner.listFiles(dirPath));
  }
}

async function createTerminalBenchDockerVerificationAttempt(
  options: CreateTerminalBenchDockerVerificationAttemptOptions
): Promise<SandboxExecutedVerificationAttempt> {
  const lifecycleTimeoutMs = terminalBenchDockerBoundedLifecycleTimeoutMs(
    options.timeoutMs,
    300_000,
    "executed verifier lifecycle timeout"
  );
  throwIfVerificationAttemptAborted(options.signal);
  const resourceNames = createTerminalBenchDockerVerificationAttemptResourceNames(
    options.sourceContainerName,
    options.workspaceRoot
  );
  const stagingBaseDir = terminalBenchDockerVerificationStagingBaseDir();
  await mkdir(stagingBaseDir, { recursive: true });
  const stagingRoot = await mkdtemp(path.join(stagingBaseDir, "executed-spec-"));
  const plan: TerminalBenchDockerVerificationAttemptPlan = {
    sourceContainerName: options.sourceContainerName,
    sourceContainerId: options.sourceContainerId,
    ownershipToken: randomUUID(),
    ...resourceNames,
    workspaceRoot: options.workspaceRoot,
    stagingRoot
  };
  const commands = terminalBenchDockerVerificationAttemptCommandPlan(plan);
  const resources: TerminalBenchDockerVerificationResources = {
    snapshotImageCreated: false,
    snapshotImageCreationAmbiguous: false,
    snapshotContainerCreated: false,
    snapshotContainerCreationAmbiguous: false,
    attemptImageCreated: false,
    attemptImageCreationAmbiguous: false,
    attemptContainerCreated: false,
    attemptContainerCreationAmbiguous: false
  };

  try {
    await assertTerminalBenchDockerVerificationResourcesAbsent(plan);
    throwIfVerificationAttemptAborted(options.signal);
    await mkdir(path.join(stagingRoot, "workspace"), { recursive: true });
    await snapshotTerminalBenchDockerVerificationSource(
      commands,
      resources,
      {
        id: options.sourceContainerId,
        paused: options.sourceInitiallyPaused
      },
      options.sourceContainerName,
      lifecycleTimeoutMs,
      options.signal
    );
    resources.snapshotContainerCreated = true;
    await runTerminalBenchDockerVerificationStage(
      commands.createSnapshotContainer,
      "create source snapshot export container",
      lifecycleTimeoutMs,
      options.signal,
      (result) => {
        resources.snapshotContainerCreationAmbiguous = dockerCommandCompletionIsAmbiguous(result);
      }
    );
    await runTerminalBenchDockerVerificationStage(
      commands.exportSnapshotFilesystem,
      "export source snapshot filesystem",
      lifecycleTimeoutMs,
      options.signal
    );
    resources.attemptImageCreated = true;
    await runTerminalBenchDockerVerificationStage(
      commands.importSanitizedImage,
      "create environment-scrubbed verifier image",
      lifecycleTimeoutMs,
      options.signal,
      (result) => {
        resources.attemptImageCreationAmbiguous = dockerCommandCompletionIsAmbiguous(result);
      }
    );
    resources.attemptContainerCreated = true;
    await runTerminalBenchDockerVerificationStage(
      commands.create,
      "create isolated verifier container",
      lifecycleTimeoutMs,
      options.signal,
      (result) => {
        resources.attemptContainerCreationAmbiguous = dockerCommandCompletionIsAmbiguous(result);
      }
    );
    await runTerminalBenchDockerVerificationStage(
      commands.copyWorkspaceToAttempt,
      "copy workspace into isolated verifier container",
      lifecycleTimeoutMs,
      options.signal
    );
    await runTerminalBenchDockerVerificationStage(commands.start, "start isolated verifier container", lifecycleTimeoutMs, options.signal);
    await removeTerminalBenchDockerVerificationStagingRoot(stagingRoot);
  } catch (error) {
    const cleanupFailures: string[] = [];
    try {
      await removeTerminalBenchDockerVerificationStagingRoot(stagingRoot);
    } catch (cleanupError) {
      cleanupFailures.push(`staging directory: ${errorMessage(cleanupError)}`);
    }
    try {
      await disposeTerminalBenchDockerVerificationResources(plan, resources, lifecycleTimeoutMs);
    } catch (cleanupError) {
      cleanupFailures.push(errorMessage(cleanupError));
    }
    throw withTerminalBenchDockerVerificationCleanupFailures(error, cleanupFailures);
  }

  const lifecycle = new TerminalBenchDockerVerificationAttemptLifecycle();
  const sandbox = new TerminalBenchDockerVerificationAttemptSandbox(
    options.createSandbox(resourceNames.attemptContainerName),
    lifecycle
  );
  let disposePromise: Promise<void> | undefined;
  return {
    sandbox,
    workspaceRoot: verificationWorkspaceRoot(options.workspaceRoot),
    dispose: () => {
      if (disposePromise === undefined) {
        const pending = (async () => {
          const failures: string[] = [];
          try {
            await terminalBenchDockerAwaitBounded(
              lifecycle.revokeAndDrain(),
              lifecycleTimeoutMs,
              `active executed-verifier operations did not drain for ${plan.attemptContainerName}`
            );
          } catch (error) {
            failures.push(errorMessage(error));
          }
          try {
            await disposeTerminalBenchDockerVerificationResources(
              plan,
              {
                snapshotImageCreated: true,
                snapshotImageCreationAmbiguous: false,
                snapshotContainerCreated: true,
                snapshotContainerCreationAmbiguous: false,
                attemptImageCreated: true,
                attemptImageCreationAmbiguous: false,
                attemptContainerCreated: true,
                attemptContainerCreationAmbiguous: false
              },
              lifecycleTimeoutMs
            );
          } catch (error) {
            failures.push(errorMessage(error));
          }
          if (failures.length > 0) {
            throw new Error(`unable to dispose executed verification attempt:\n${failures.join("\n")}`);
          }
        })();
        disposePromise = pending;
        void pending.catch(() => {
          // A failed cleanup may be transient. Keep concurrent callers joined to
          // this attempt, then permit a later caller to retry every resource.
          if (disposePromise === pending) {
            disposePromise = undefined;
          }
        });
      }
      return disposePromise;
    }
  };
}

interface TerminalBenchDockerVerificationResources {
  snapshotImageCreated: boolean;
  snapshotImageCreationAmbiguous: boolean;
  snapshotContainerCreated: boolean;
  snapshotContainerCreationAmbiguous: boolean;
  attemptImageCreated: boolean;
  attemptImageCreationAmbiguous: boolean;
  attemptContainerCreated: boolean;
  attemptContainerCreationAmbiguous: boolean;
}

interface TerminalBenchDockerVerificationSourceInspection {
  readonly id: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly paused: boolean;
  readonly networkMode: string;
  readonly mounts: readonly TerminalBenchDockerSourceMount[];
  readonly links: readonly string[];
  readonly volumesFrom: readonly string[];
  readonly ipcMode: string;
  readonly pidMode: string;
}

interface TerminalBenchDockerSourceMount {
  readonly Destination?: unknown;
  readonly RW?: unknown;
}

const TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS = 12;
const TERMINAL_BENCH_DOCKER_CONVERGENCE_INITIAL_BACKOFF_MS = 50;
const TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_BACKOFF_MS = 10_000;
const TERMINAL_BENCH_DOCKER_STABILITY_QUIET_MS = 1_000;
const TERMINAL_BENCH_DOCKER_STABILITY_MIN_TIMEOUT_MS = 10_000;
const TERMINAL_BENCH_DOCKER_CLIENT_FORCE_KILL_GRACE_MS = 2_000;

async function inspectTerminalBenchDockerVerificationSource(
  containerName: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<TerminalBenchDockerVerificationSourceInspection> {
  throwIfVerificationAttemptAborted(signal);
  const result = await runHostCommand({
    command: "docker",
    args: [
      "inspect",
      "--format",
      [
        "{{json .Id}}",
        "{{json .Config.Labels}}",
        "{{json .State.Paused}}",
        "{{json .HostConfig.NetworkMode}}",
        "{{json .Mounts}}",
        "{{json .HostConfig.Links}}",
        "{{json .HostConfig.VolumesFrom}}",
        "{{json .HostConfig.IpcMode}}",
        "{{json .HostConfig.PidMode}}"
      ].join("\n"),
      containerName
    ],
    timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs),
    ...(signal !== undefined ? { signal } : {})
  });
  throwIfVerificationAttemptAborted(signal);
  if (result.timedOut) {
    throw new Error(`timed out while inspecting source container ${containerName}`);
  }
  if (result.cancelled) {
    throw new Error(`cancelled while inspecting source container ${containerName}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`unable to inspect source container ${containerName}: ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
  }

  let fields: unknown[];
  try {
    fields = result.stdout.trim().split("\n").map((field) => JSON.parse(field));
  } catch (error) {
    throw new Error(`source container inspection returned invalid JSON: ${errorMessage(error)}`);
  }
  const [id, labels, paused, networkMode, mounts, links, volumesFrom, ipcMode, pidMode] = fields;
  if (
    typeof id !== "string" || id.length === 0 ||
    (labels !== null && (typeof labels !== "object" || Array.isArray(labels))) ||
    typeof paused !== "boolean" ||
    typeof networkMode !== "string" ||
    typeof ipcMode !== "string" ||
    typeof pidMode !== "string"
  ) {
    throw new Error("source container inspection omitted pause or network state");
  }
  if (!Array.isArray(mounts)) {
    throw new Error("source container inspection omitted mounts");
  }
  return {
    id,
    labels: stringRecord(labels),
    paused,
    networkMode,
    mounts: mounts.filter((mount): mount is TerminalBenchDockerSourceMount => (
      typeof mount === "object" && mount !== null
    )),
    links: stringArray(links),
    volumesFrom: stringArray(volumesFrom),
    ipcMode,
    pidMode
  };
}

function assertTerminalBenchDockerVerificationSourceIsSelfContained(
  source: TerminalBenchDockerVerificationSourceInspection,
  workspaceRoot: string
): void {
  if (source.networkMode.toLowerCase() !== "none") {
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "source-network-enabled",
      `source container uses Docker network mode ${source.networkMode}; verifier clones use none`
    );
  }
  if (
    source.links.length > 0 ||
    source.volumesFrom.length > 0 ||
    !dockerNamespaceModeIsSelfContained(source.ipcMode) ||
    !dockerNamespaceModeIsSelfContained(source.pidMode)
  ) {
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "source-services-required",
      "source container has linked containers, shared namespaces, or volumes-from dependencies that are not cloned"
    );
  }
  const normalizedWorkspaceRoot = path.posix.normalize(workspaceRoot);
  const unsupportedMounts = source.mounts.flatMap((mount) => {
    const destination = typeof mount.Destination === "string"
      ? path.posix.normalize(mount.Destination)
      : "<unknown>";
    return destination === normalizedWorkspaceRoot ? [] : [destination];
  });
  if (unsupportedMounts.length > 0) {
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "source-shared-writable-mounts",
      `source container has mounts other than the exact workspace mount ${workspaceRoot}: ${unsupportedMounts.join(", ")}`
    );
  }
}

async function assertTerminalBenchDockerVerificationSourceStablyPaused(
  sourceContainerName: string,
  initialSource: TerminalBenchDockerVerificationSourceInspection,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<TerminalBenchDockerVerificationSourceInspection> {
  if (!initialSource.paused) {
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "source-pause-ownership-unproven",
      `source container ${sourceContainerName} is running; verifier staging will not pause or unpause it without an atomic Docker pause transition`
    );
  }
  const deadline = Date.now() + terminalBenchDockerStabilityTimeoutMs(timeoutMs);
  const stableSince = Date.now();
  let latest = initialSource;
  for (let attempt = 1; attempt <= TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS && Date.now() <= deadline; attempt += 1) {
    throwIfVerificationAttemptAborted(signal);
    latest = await inspectTerminalBenchDockerVerificationSource(sourceContainerName, timeoutMs, signal);
    if (latest.id !== initialSource.id) {
      throw new TerminalBenchDockerVerificationInconclusiveError(
        "source-pause-state-changed",
        `source container ${sourceContainerName} was replaced while confirming its paused state`
      );
    }
    if (!latest.paused) {
      throw new TerminalBenchDockerVerificationInconclusiveError(
        "source-pause-state-changed",
        `source container ${sourceContainerName} was externally unpaused while confirming its paused state`
      );
    }
    if (Date.now() - stableSince >= TERMINAL_BENCH_DOCKER_STABILITY_QUIET_MS) {
      return latest;
    }
    await terminalBenchDockerConvergenceBackoff(deadline, attempt);
  }
  throw new Error(`unable to confirm source container ${sourceContainerName} remained paused over the stability window`);
}

async function assertTerminalBenchDockerVerificationSourceRemainsPaused(
  sourceContainerName: string,
  initialSource: Pick<TerminalBenchDockerVerificationSourceInspection, "id" | "paused">,
  timeoutMs: number
): Promise<void> {
  if (!initialSource.paused) {
    throw new TerminalBenchDockerVerificationInconclusiveError(
      "source-pause-ownership-unproven",
      `source container ${sourceContainerName} was not paused before verifier staging`
    );
  }
  const deadline = Date.now() + terminalBenchDockerStabilityTimeoutMs(timeoutMs);
  let stableSince: number | undefined;
  let lastFailure: string | undefined;
  for (let attempt = 1; attempt <= TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS && Date.now() <= deadline; attempt += 1) {
    try {
      const source = await inspectTerminalBenchDockerVerificationSource(sourceContainerName, timeoutMs);
      if (source.id !== initialSource.id) {
        throw new TerminalBenchDockerVerificationInconclusiveError(
          "source-pause-state-changed",
          `source container ${sourceContainerName} was replaced during verifier staging`
        );
      }
      if (!source.paused) {
        throw new TerminalBenchDockerVerificationInconclusiveError(
          "source-pause-state-changed",
          `source container ${sourceContainerName} was externally unpaused during verifier staging`
        );
      }
      stableSince ??= Date.now();
      if (Date.now() - stableSince >= TERMINAL_BENCH_DOCKER_STABILITY_QUIET_MS) {
        return;
      }
    } catch (error) {
      if (error instanceof TerminalBenchDockerVerificationInconclusiveError) {
        throw error;
      }
      stableSince = undefined;
      lastFailure = errorMessage(error);
    }
    await terminalBenchDockerConvergenceBackoff(deadline, attempt);
  }

  throw new Error(
    `unable to verify source container ${sourceContainerName} remained paused over the stability window` +
    (lastFailure !== undefined ? `: ${lastFailure}` : "")
  );
}

async function snapshotTerminalBenchDockerVerificationSource(
  commands: TerminalBenchDockerVerificationAttemptCommandPlan,
  resources: TerminalBenchDockerVerificationResources,
  initialSource: Pick<TerminalBenchDockerVerificationSourceInspection, "id" | "paused">,
  sourceContainerName: string,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<void> {
  let snapshotError: unknown;
  try {
    throwIfVerificationAttemptAborted(signal);
    if (!initialSource.paused) {
      throw new TerminalBenchDockerVerificationInconclusiveError(
        "source-pause-ownership-unproven",
        `source container ${sourceContainerName} is running; verifier staging will not mutate its pause state`
      );
    }
    resources.snapshotImageCreated = true;
    await runTerminalBenchDockerVerificationStage(
      commands.snapshot,
      "snapshot source container",
      timeoutMs,
      signal,
      (result) => {
        resources.snapshotImageCreationAmbiguous = dockerCommandCompletionIsAmbiguous(result);
      }
    );
    await runTerminalBenchDockerVerificationStage(
      commands.copyWorkspaceFromSource,
      "stage source workspace",
      timeoutMs,
      signal
    );
  } catch (error) {
    snapshotError = error;
  } finally {
    try {
      // Do not propagate cancellation while proving that staging did not alter
      // the externally controlled source state.
      await assertTerminalBenchDockerVerificationSourceRemainsPaused(
        sourceContainerName,
        initialSource,
        timeoutMs
      );
    } catch (restoreError) {
      snapshotError = snapshotError === undefined
        ? restoreError
        : withTerminalBenchDockerVerificationCleanupFailures(snapshotError, [
            `source pause-state verification: ${errorMessage(restoreError)}`
          ]);
    }
  }
  if (snapshotError !== undefined) {
    throw snapshotError;
  }
}

async function runTerminalBenchDockerVerificationStage(
  command: TerminalBenchDockerWorkspaceCommandPlan,
  stage: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onSettled?: (result: SandboxCommandResult) => void
): Promise<void> {
  throwIfVerificationAttemptAborted(signal);
  const result = await runHostCommand({
    command: command.command,
    args: [...command.args],
    timeoutMs,
    ...(signal !== undefined ? { signal } : {})
  });
  onSettled?.(result);
  throwIfVerificationAttemptAborted(signal);
  if (result.cancelled) {
    throw new Error(`executed verification staging cancelled while attempting to ${stage}`);
  }
  if (result.timedOut) {
    throw new Error(`executed verification staging timed out while attempting to ${stage}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`unable to ${stage}: ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
  }
}

async function disposeTerminalBenchDockerVerificationResources(
  plan: TerminalBenchDockerVerificationAttemptPlan,
  resources: TerminalBenchDockerVerificationResources,
  timeoutMs: number
): Promise<void> {
  const expectedLabels = terminalBenchDockerVerificationLabels(plan);
  const cleanupResources = [
    ...(resources.attemptContainerCreated ? [{
      kind: "container" as const,
      name: plan.attemptContainerName,
      ambiguous: resources.attemptContainerCreationAmbiguous
    }] : []),
    ...(resources.snapshotContainerCreated ? [{
      kind: "container" as const,
      name: plan.snapshotContainerName,
      ambiguous: resources.snapshotContainerCreationAmbiguous
    }] : []),
    ...(resources.attemptImageCreated ? [{
      kind: "image" as const,
      name: plan.attemptImage,
      ambiguous: resources.attemptImageCreationAmbiguous
    }] : []),
    ...(resources.snapshotImageCreated ? [{
      kind: "image" as const,
      name: plan.snapshotImage,
      ambiguous: resources.snapshotImageCreationAmbiguous
    }] : [])
  ];
  const results = await Promise.allSettled(cleanupResources.map((resource) => (
    removeTerminalBenchDockerOwnedResource({
      kind: resource.kind,
      mutableReference: resource.name,
      expectedLabels,
      timeoutMs,
      requiredQuietMs: resource.ambiguous
        ? terminalBenchDockerAmbiguousOperationQuietMs(timeoutMs)
        : TERMINAL_BENCH_DOCKER_STABILITY_QUIET_MS,
      context: "during executed verification disposal"
    })
  )));
  const failures = results.flatMap((result) => result.status === "rejected" ? [errorMessage(result.reason)] : []);
  if (failures.length > 0) {
    throw new Error(`unable to dispose executed verification resources:\n${failures.join("\n")}`);
  }
}

const TERMINAL_BENCH_VERIFIER_SAFE_ENV = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/root"
} as const;

const TERMINAL_BENCH_DOCKER_WORKSPACE_ROLE_LABEL = "omega.terminal-bench.role";
const TERMINAL_BENCH_DOCKER_WORKSPACE_OWNER_LABEL = "omega.terminal-bench.owner";
const TERMINAL_BENCH_DOCKER_FAILED_START_RECOVERY_LIMIT = 64;

interface TerminalBenchDockerFailedStartRecovery {
  readonly key: string;
  readonly containerId: string;
  readonly containerName: string;
  readonly ownershipToken: string;
  readonly labels: Readonly<Record<string, string>>;
}

const terminalBenchDockerFailedStartRecoveries = new Map<string, TerminalBenchDockerFailedStartRecovery>();
const terminalBenchDockerFailedStartRecoveryReservations = new Set<string>();

function terminalBenchDockerWorkspaceLabels(plan: TerminalBenchDockerWorkspacePlan): Record<string, string> {
  return {
    [TERMINAL_BENCH_DOCKER_WORKSPACE_ROLE_LABEL]: "workspace",
    [TERMINAL_BENCH_DOCKER_WORKSPACE_OWNER_LABEL]: plan.ownershipToken
  };
}

function reserveTerminalBenchDockerFailedStartRecovery(plan: TerminalBenchDockerWorkspacePlan): void {
  if (
    terminalBenchDockerFailedStartRecoveries.size + terminalBenchDockerFailedStartRecoveryReservations.size >=
    TERMINAL_BENCH_DOCKER_FAILED_START_RECOVERY_LIMIT
  ) {
    throw new Error(
      `refusing Docker workspace startup because ${TERMINAL_BENCH_DOCKER_FAILED_START_RECOVERY_LIMIT} ` +
      "failed-start recovery slots are occupied"
    );
  }
  terminalBenchDockerFailedStartRecoveryReservations.add(plan.ownershipToken);
}

function releaseTerminalBenchDockerFailedStartRecoveryReservation(plan: TerminalBenchDockerWorkspacePlan): void {
  terminalBenchDockerFailedStartRecoveryReservations.delete(plan.ownershipToken);
}

function retainTerminalBenchDockerFailedStartRecovery(
  plan: TerminalBenchDockerWorkspacePlan,
  containerId: string
): void {
  releaseTerminalBenchDockerFailedStartRecoveryReservation(plan);
  if (!/^[0-9a-f]{64}$/.test(containerId)) {
    throw new Error("cannot retain failed Docker startup without a full immutable container ID");
  }
  const key = `${containerId}:${plan.ownershipToken}`;
  terminalBenchDockerFailedStartRecoveries.set(key, {
    key,
    containerId,
    containerName: plan.containerName,
    ownershipToken: plan.ownershipToken,
    labels: terminalBenchDockerWorkspaceLabels(plan)
  });
}

async function recoverTerminalBenchDockerFailedStarts(timeoutMs: number): Promise<void> {
  const recoveries = [...terminalBenchDockerFailedStartRecoveries.values()];
  if (recoveries.length === 0) {
    return;
  }
  const results = await Promise.allSettled(recoveries.map(async (recovery) => {
    const candidate = await inspectTerminalBenchDockerResource("container", recovery.containerId, timeoutMs);
    if (candidate === undefined) {
      terminalBenchDockerFailedStartRecoveries.delete(recovery.key);
      return;
    }
    if (candidate.id !== recovery.containerId) {
      throw new Error(
        `refusing failed-start recovery because Docker container identity changed for ${recovery.containerId}`
      );
    }
    assertTerminalBenchDockerResourceLabels(
      candidate.labels,
      recovery.labels,
      `failed-start container ${recovery.containerId}`
    );
    await removeTerminalBenchDockerDirectContainer(recovery.containerId, timeoutMs);
    terminalBenchDockerFailedStartRecoveries.delete(recovery.key);
  }));
  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [
        `cannot recover failed Docker startup ${recoveries[index]!.containerId} ` +
        `(${recoveries[index]!.containerName}, owner ${recoveries[index]!.ownershipToken}): ${errorMessage(result.reason)}`
      ]
    : []);
  if (failures.length > 0) {
    throw new Error(`failed Docker startup recovery did not converge:\n${failures.join("\n")}`);
  }
}

type TerminalBenchDockerResourceKind = "container" | "image" | "network" | "volume";

interface TerminalBenchDockerResourceIdentity {
  readonly kind: TerminalBenchDockerResourceKind;
  readonly id: string;
  readonly labels: Readonly<Record<string, string>>;
}

async function inspectTerminalBenchDockerResource(
  kind: TerminalBenchDockerResourceKind,
  reference: string,
  timeoutMs: number
): Promise<TerminalBenchDockerResourceIdentity | undefined> {
  dockerPositionalIdentifier(reference, `${kind} reference`);
  const idTemplate = kind === "volume" ? "{{json .Name}}" : "{{json .Id}}";
  const labelsTemplate = kind === "container" || kind === "image"
    ? "{{json .Config.Labels}}"
    : "{{json .Labels}}";
  const result = await runHostCommand({
    command: "docker",
    args: [kind, "inspect", "--format", `${idTemplate}\n${labelsTemplate}`, reference],
    timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs)
  });
  if (dockerCommandSucceeded(result)) {
    let fields: unknown[];
    try {
      fields = result.stdout.trim().split("\n").map((field) => JSON.parse(field));
    } catch (error) {
      throw new Error(`Docker ${kind} inspection returned invalid JSON for ${reference}: ${errorMessage(error)}`);
    }
    const [id, labels] = fields;
    if (typeof id !== "string" || id.length === 0) {
      throw new Error(`Docker ${kind} inspection omitted immutable identity for ${reference}`);
    }
    return { kind, id, labels: stringRecord(labels) };
  }
  if (isDockerResourceAlreadyAbsent(result)) {
    return undefined;
  }
  throw new Error(
    `cannot inspect Docker ${kind} ${reference}: ${(result.stderr || result.stdout || "inspection failed").trim().slice(0, 600)}`
  );
}

function assertTerminalBenchDockerResourceLabels(
  actual: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>,
  resource: string
): void {
  const mismatch = Object.entries(expected).find(([key, value]) => actual[key] !== value);
  if (mismatch !== undefined) {
    throw new Error(`refusing to remove foreign Docker resource ${resource}; ownership label ${mismatch[0]} does not match`);
  }
}

function terminalBenchDockerRemoveResourceArgs(identity: TerminalBenchDockerResourceIdentity): string[] {
  switch (identity.kind) {
    case "container": return ["rm", "-f", identity.id];
    case "image": throw new Error("refusing automatic Docker image deletion because immutable image IDs may carry foreign tags");
    case "network": return ["network", "rm", identity.id];
    case "volume": throw new Error("Docker volumes do not expose an immutable identity and cannot be deleted race-safely");
  }
}

async function removeTerminalBenchDockerOwnedResource(options: {
  readonly kind: TerminalBenchDockerResourceKind;
  readonly mutableReference?: string;
  readonly identity?: TerminalBenchDockerResourceIdentity;
  readonly expectedLabels: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly requiredQuietMs: number;
  readonly context: string;
}): Promise<void> {
  if (options.kind === "volume") {
    throw new Error("refusing automatic Docker volume deletion because Docker volumes have no immutable identity");
  }
  const deadline = Date.now() + Math.max(
    terminalBenchDockerStabilityTimeoutMs(options.timeoutMs),
    options.requiredQuietMs + TERMINAL_BENCH_DOCKER_STABILITY_MIN_TIMEOUT_MS
  );
  const cleanupFailures = new Set<string>();
  let identity = options.identity;
  let stableAbsentSince: number | undefined;
  let attempts = 0;

  if (identity === undefined && options.mutableReference === undefined) {
    throw new Error(`cannot clean Docker ${options.kind} without a reference or captured identity`);
  }

  // Resolve a mutable name once. After ownership is established, every delete
  // and absence check uses only the captured daemon identity.
  while (
    identity === undefined &&
    attempts < TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS &&
    Date.now() <= deadline
  ) {
    attempts += 1;
    const candidate = await inspectTerminalBenchDockerResource(
      options.kind,
      options.mutableReference!,
      options.timeoutMs
    );
    if (candidate === undefined) {
      stableAbsentSince ??= Date.now();
      if (Date.now() - stableAbsentSince >= options.requiredQuietMs) {
        return;
      }
    } else {
      assertTerminalBenchDockerResourceLabels(
        candidate.labels,
        options.expectedLabels,
        `${options.kind} ${options.mutableReference}`
      );
      identity = candidate;
      stableAbsentSince = undefined;
    }
    await terminalBenchDockerConvergenceBackoff(deadline, attempts);
  }
  if (identity === undefined) {
    throw new Error(`unable to resolve owned Docker ${options.kind} ${options.mutableReference} ${options.context}`);
  }

  assertTerminalBenchDockerResourceLabels(identity.labels, options.expectedLabels, `${identity.kind} ${identity.id}`);
  stableAbsentSince = undefined;
  while (attempts < TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS && Date.now() <= deadline) {
    attempts += 1;
    const current = await inspectTerminalBenchDockerResource(identity.kind, identity.id, options.timeoutMs);
    if (current === undefined) {
      stableAbsentSince ??= Date.now();
      if (Date.now() - stableAbsentSince >= options.requiredQuietMs) {
        if (cleanupFailures.size > 0) {
          throw new Error(
            `Docker ${identity.kind} cleanup reported failures for ${identity.id} ${options.context}: ${[...cleanupFailures].join("; ")}`
          );
        }
        return;
      }
    } else {
      stableAbsentSince = undefined;
      assertTerminalBenchDockerResourceLabels(current.labels, options.expectedLabels, `${current.kind} ${current.id}`);
      const removeArgs = terminalBenchDockerRemoveResourceArgs(identity);
      const result = await runHostCommand({
        command: "docker",
        args: removeArgs,
        timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(options.timeoutMs)
      });
      if (!dockerCommandSucceeded(result) && !isDockerResourceAlreadyAbsent(result)) {
        cleanupFailures.add(
          `${removeArgs.join(" ")}: ${(result.stderr || result.stdout || "cleanup failed").trim().slice(0, 600)}`
        );
      }
    }
    await terminalBenchDockerConvergenceBackoff(deadline, attempts);
  }
  throw new Error(
    `unable to verify Docker ${identity.kind} ${identity.id} is stably absent after at most ` +
    `${TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS} attempts ${options.context}`
  );
}

const TERMINAL_BENCH_DOCKER_COMPOSE_PROJECT_LABEL = "com.docker.compose.project";

function terminalBenchDockerComposeOwnershipLabels(
  plan: TerminalBenchDockerWorkspacePlan
): Readonly<Record<string, string>> {
  const project = plan.composeProject;
  if (plan.mode !== "compose" || project === undefined) {
    throw new Error(`Terminal-Bench Docker Compose plan is missing a project: ${plan.taskId}`);
  }
  return {
    [TERMINAL_BENCH_DOCKER_COMPOSE_PROJECT_LABEL]: project,
    ...terminalBenchDockerWorkspaceLabels(plan)
  };
}

async function terminalBenchDockerComposeProjectResourceReferences(
  plan: TerminalBenchDockerWorkspacePlan,
  timeoutMs: number,
  includeImages: boolean
): Promise<readonly { readonly kind: TerminalBenchDockerResourceKind; readonly reference: string }[]> {
  const project = plan.composeProject;
  if (plan.mode !== "compose" || project === undefined) {
    throw new Error(`Terminal-Bench Docker Compose plan is missing a project: ${plan.taskId}`);
  }
  const projectFilter = `label=${TERMINAL_BENCH_DOCKER_COMPOSE_PROJECT_LABEL}=${project}`;
  const queries: readonly {
    readonly kind: TerminalBenchDockerResourceKind;
    readonly args: readonly string[];
  }[] = [
    { kind: "container", args: ["ps", "--all", "--quiet", "--filter", projectFilter] },
    { kind: "network", args: ["network", "ls", "--quiet", "--filter", projectFilter] },
    { kind: "volume", args: ["volume", "ls", "--quiet", "--filter", projectFilter] },
    ...(includeImages ? [{
      kind: "image" as const,
      args: [...dockerComposeBaseArgs(plan), "images", "--quiet"]
    }] : [])
  ];
  const results = await Promise.all(queries.map(async (query) => ({
    query,
    result: await runHostCommand({
      command: "docker",
      args: [...query.args],
      timeoutMs: terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs)
    })
  })));
  return results.flatMap(({ query, result }) => {
    if (!dockerCommandSucceeded(result)) {
      throw new Error(
        `cannot inspect Docker Compose ${query.kind} resources for ${project}: ` +
        `${(result.stderr || result.stdout || "inspection failed").trim().slice(0, 600)}`
      );
    }
    return uniqueStrings(result.stdout.split("\n").map((value) => value.trim()).filter(Boolean))
      .map((reference) => ({ kind: query.kind, reference }));
  });
}

async function terminalBenchDockerComposeProjectResources(
  plan: TerminalBenchDockerWorkspacePlan,
  timeoutMs: number,
  includeImages: boolean
): Promise<{
  readonly owned: readonly TerminalBenchDockerResourceIdentity[];
  readonly foreign: readonly string[];
  readonly volumes: readonly string[];
}> {
  const expectedLabels = terminalBenchDockerComposeOwnershipLabels(plan);
  const references = await terminalBenchDockerComposeProjectResourceReferences(plan, timeoutMs, includeImages);
  const inspected = await Promise.all(references.map(async ({ kind, reference }) => {
    const identity = await inspectTerminalBenchDockerResource(kind, reference, timeoutMs);
    if (identity === undefined) {
      // A resource that disappeared between listing and immutable inspection
      // cannot enter the ownership ledger and therefore cannot be deleted.
      return { status: "absent" as const };
    }
    if (kind === "volume") {
      return { status: "volume" as const, identity };
    }
    const owned = Object.entries(expectedLabels).every(([key, value]) => identity.labels[key] === value);
    return owned
      ? { status: "owned" as const, identity }
      : { status: "foreign" as const, identity };
  }));
  const resources = new Map<string, TerminalBenchDockerResourceIdentity>();
  const foreign: string[] = [];
  const volumes: string[] = [];
  for (const result of inspected) {
    if (result.status === "owned") {
      resources.set(`${result.identity.kind}:${result.identity.id}`, result.identity);
    } else if (result.status === "foreign") {
      foreign.push(`${result.identity.kind}:${result.identity.id}`);
    } else if (result.status === "volume") {
      volumes.push(result.identity.id);
    }
  }
  return { owned: [...resources.values()], foreign, volumes };
}

async function assertTerminalBenchDockerComposeProjectUnclaimed(
  plan: TerminalBenchDockerWorkspacePlan,
  timeoutMs: number
): Promise<void> {
  const resources = await terminalBenchDockerComposeProjectResourceReferences(plan, timeoutMs, false);
  if (resources.length > 0) {
    throw new Error(
      `refusing to use occupied Docker Compose project ${plan.composeProject}; existing resources are not owned by this workspace`
    );
  }
}

function terminalBenchDockerVerificationResourceKey(sourceContainerName: string, workspaceRoot: string): string {
  return createHash("sha256")
    .update(`${sourceContainerName}\u0000${verificationWorkspaceRoot(workspaceRoot)}`)
    .digest("hex")
    .slice(0, 20);
}

/**
 * Names retain a deterministic source key for traceability, but every attempt
 * carries a UUID-derived suffix so concurrent attempts cannot share cleanup
 * targets.
 */
export function createTerminalBenchDockerVerificationAttemptResourceNames(
  sourceContainerName: string,
  workspaceRoot: string
): TerminalBenchDockerVerificationAttemptResourceNames {
  const sourceKey = terminalBenchDockerVerificationResourceKey(sourceContainerName, workspaceRoot);
  const attemptSuffix = `attempt-${randomUUID()}`;
  const resourceSuffix = `${sourceKey}-${attemptSuffix}`;
  return {
    attemptContainerName: `omega-tbench-verify-${resourceSuffix}`,
    attemptImage: `omega-tbench-verify-image-${resourceSuffix}:latest`,
    snapshotImage: `omega-tbench-verify-snapshot-${resourceSuffix}:latest`,
    snapshotContainerName: `omega-tbench-verify-export-${resourceSuffix}`
  };
}

function terminalBenchDockerVerificationLabels(
  plan: TerminalBenchDockerVerificationAttemptPlan
): Record<string, string> {
  return {
    "omega.terminal-bench.role": "executed-verifier",
    "omega.terminal-bench.owner": plan.ownershipToken,
    "omega.terminal-bench.clone-key": terminalBenchDockerVerificationResourceKey(
      plan.sourceContainerName,
      plan.workspaceRoot
    )
  };
}

function dockerLabelArgs(labels: Record<string, string>): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
}

function dockerLabelChangeArgs(labels: Record<string, string>): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ["--change", `LABEL ${key}=${value}`]);
}

function dockerEnvChangeArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([key, value]) => ["--change", `ENV ${key}=${value}`]);
}

async function assertTerminalBenchDockerVerificationResourcesAbsent(
  plan: TerminalBenchDockerVerificationAttemptPlan
): Promise<void> {
  await Promise.all([
    assertTerminalBenchDockerResourceAbsent("container", plan.attemptContainerName),
    assertTerminalBenchDockerResourceAbsent("container", plan.snapshotContainerName),
    assertTerminalBenchDockerResourceAbsent("image", plan.attemptImage),
    assertTerminalBenchDockerResourceAbsent("image", plan.snapshotImage)
  ]);
}

async function assertTerminalBenchDockerResourceAbsent(kind: "container" | "image", name: string): Promise<void> {
  const resource = await inspectTerminalBenchDockerResource(kind, name, 30_000);
  if (resource !== undefined) {
    throw new Error(`deterministic executed verification ${kind} resource already exists: ${name}`);
  }
}

function isDockerResourceAlreadyAbsent(result: SandboxCommandResult): boolean {
  if (result.exitCode === 0) {
    return false;
  }
  const detail = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return detail.includes("no such container") ||
    detail.includes("no such image") ||
    detail.includes("no such object") ||
    detail.includes("no such volume") ||
    (detail.includes("network") && detail.includes("not found"));
}

async function removeTerminalBenchDockerVerificationStagingRoot(stagingRoot: string): Promise<void> {
  await rm(stagingRoot, { recursive: true, force: true });
  try {
    await lstat(stagingRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new Error(`executed verification staging directory is still present after cleanup: ${stagingRoot}`);
}

function withTerminalBenchDockerVerificationCleanupFailures(error: unknown, cleanupFailures: readonly string[]): Error {
  const primary = error instanceof Error ? error : new Error(String(error));
  if (cleanupFailures.length === 0) {
    return primary;
  }
  return new Error(`${primary.message}\ncleanup failed:\n${cleanupFailures.join("\n")}`, { cause: primary });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}

function dockerNamespaceModeIsSelfContained(mode: string): boolean {
  return mode === "" || mode === "private";
}

function dockerCommandSucceeded(result: SandboxCommandResult): boolean {
  return result.exitCode === 0 && !result.timedOut && !result.cancelled;
}

function dockerCommandCompletionIsAmbiguous(result: SandboxCommandResult): boolean {
  return result.timedOut || result.cancelled === true;
}

function terminalBenchDockerAmbiguousOperationQuietMs(timeoutMs: number): number {
  const operationTimeoutMs = timeoutMs > 0 ? timeoutMs : 30_000;
  return operationTimeoutMs + TERMINAL_BENCH_DOCKER_CLIENT_FORCE_KILL_GRACE_MS;
}

function terminalBenchDockerStabilityTimeoutMs(timeoutMs: number): number {
  return terminalBenchDockerAmbiguousOperationQuietMs(timeoutMs) +
    TERMINAL_BENCH_DOCKER_STABILITY_MIN_TIMEOUT_MS;
}

function terminalBenchDockerConvergenceCommandTimeoutMs(timeoutMs: number): number {
  if (timeoutMs === 0) {
    return 30_000;
  }
  return Math.min(Math.max(timeoutMs, 1_000), 30_000);
}

function terminalBenchDockerAgentExecTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error("Docker agent exec timeout must be zero or a finite positive number");
  }
  return timeoutMs;
}

function terminalBenchDockerCombinedAbortSignal(
  callerSignal: AbortSignal | undefined,
  lifecycleSignal: AbortSignal
): AbortSignal {
  return callerSignal === undefined
    ? lifecycleSignal
    : AbortSignal.any([callerSignal, lifecycleSignal]);
}

function terminalBenchDockerBoundedLifecycleTimeoutMs(
  timeoutMs: number | undefined,
  defaultTimeoutMs: number,
  label: string
): number {
  const normalized = timeoutMs === undefined || timeoutMs === 0 ? defaultTimeoutMs : timeoutMs;
  if (!Number.isFinite(normalized) || normalized <= 0) {
    throw new Error(`${label} must be a finite positive number, or zero to use the safe default`);
  }
  return normalized;
}

async function terminalBenchDockerAwaitBounded<T>(
  operation: Promise<T>,
  timeoutMs: number,
  detail: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${detail} within ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function terminalBenchDockerConvergenceBackoff(deadline: number, completedAttempts: number): Promise<void> {
  const remainingMs = deadline - Date.now();
  const remainingIntervals = TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_ATTEMPTS - completedAttempts;
  if (remainingMs <= 0 || remainingIntervals <= 0) {
    return;
  }
  const exponentialMs = Math.min(
    TERMINAL_BENCH_DOCKER_CONVERGENCE_INITIAL_BACKOFF_MS * (2 ** Math.max(0, completedAttempts - 1)),
    TERMINAL_BENCH_DOCKER_CONVERGENCE_MAX_BACKOFF_MS
  );
  const spreadMs = Math.ceil(remainingMs / remainingIntervals);
  await delay(Math.min(remainingMs, Math.max(exponentialMs, spreadMs)));
}

function delay(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}

function verificationWorkspaceRoot(value: string): string {
  const normalized = path.posix.normalize(value);
  if (!normalized.startsWith("/")) {
    throw new Error("Terminal-Bench verifier workspace root must be absolute.");
  }
  if (normalized !== "/app") {
    throw new Error(
      `Terminal-Bench executed verification requires canonical container workdir /app; received ${normalized}.`
    );
  }
  return normalized;
}

function terminalBenchDockerVerificationStagingBaseDir(): string {
  // This file lives at packages/bench/{src,dist}; derive the repository root
  // rather than trusting a caller's working directory.
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  return path.join(repositoryRoot, ".omega", "experiments", "terminal-bench", "temp");
}

function throwIfVerificationAttemptAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error ? signal.reason : new Error("executed verification staging cancelled");
}

async function assertTerminalBenchDockerComposeRuntimeIsSafelyOwned(
  plan: TerminalBenchDockerWorkspacePlan
): Promise<void> {
  if (plan.mode !== "compose" || !plan.composeFile || !plan.composeService) {
    throw new Error(`Terminal-Bench Docker Compose plan is incomplete: ${plan.taskId}`);
  }
  const unsupported = (detail: string): never => {
    throw new Error(`Docker Compose workspace startup is unsupported without complete immutable ownership: ${detail}`);
  };
  if (plan.network !== "none") unsupported("the workspace network policy is not none");
  if (plan.build) unsupported("Compose builds cannot owner-label every created image");
  if (plan.removeImageOnDispose) unsupported("Compose image deletion cannot prove per-workspace ownership");
  if ((plan.composeDependencyServices?.length ?? 0) > 0) unsupported("dependency services create containers without the workspace ownership token");

  const parsed = YAML.parse(await readFile(plan.composeFile, "utf8")) as unknown;
  const root = composeRecord(parsed);
  const services = composeRecord(root?.services);
  const service = composeRecord(services?.[plan.composeService]);
  if (!root || !services || !service) {
    return unsupported(`service ${plan.composeService} is not a concrete mapping`);
  }
  if (root.include !== undefined || service.extends !== undefined) unsupported("include/extends cannot be statically ownership-audited");
  if (composeRecordHasEntries(root.networks)) unsupported("top-level networks can create resources without the workspace ownership token");
  if (composeRecordHasEntries(root.volumes)) unsupported("Docker volumes have no immutable identity for race-safe deletion");
  if (service.build !== undefined) unsupported(`service ${plan.composeService} declares a build`);
  if (service.network_mode !== "none") unsupported(`service ${plan.composeService} must declare network_mode: none`);
  for (const dependencyKey of [
    "depends_on",
    "links",
    "external_links",
    "volumes_from",
    "networks",
    "ipc",
    "pid",
    "secrets",
    "configs"
  ]) {
    if (service[dependencyKey] !== undefined) unsupported(`service ${plan.composeService} declares ${dependencyKey}`);
  }
  const volumes = service.volumes;
  if (volumes !== undefined) {
    if (!Array.isArray(volumes)) {
      return unsupported(`service ${plan.composeService} has an invalid volumes declaration`);
    }
    for (const volume of volumes) {
      if (!terminalBenchDockerComposeVolumeIsExactWorkspaceBind(volume, plan.containerWorkdir)) {
        unsupported(`service ${plan.composeService} has a non-bind or non-workspace volume`);
      }
    }
  }
}

function composeRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function composeRecordHasEntries(value: unknown): boolean {
  const record = composeRecord(value);
  return record !== undefined && Object.keys(record).length > 0;
}

function terminalBenchDockerComposeVolumeIsExactWorkspaceBind(value: unknown, workspaceRoot: string): boolean {
  if (typeof value === "string") {
    const fields = value.split(":");
    if (fields.length < 2 || fields.length > 3) return false;
    const [source, destination] = fields;
    return source !== undefined && destination !== undefined &&
      (source.startsWith(".") || source.startsWith("/")) &&
      path.posix.normalize(destination) === workspaceRoot;
  }
  const volume = composeRecord(value);
  return volume?.type === "bind" &&
    typeof volume.source === "string" &&
    (volume.source.startsWith(".") || volume.source.startsWith("/")) &&
    typeof volume.target === "string" &&
    path.posix.normalize(volume.target) === workspaceRoot;
}

function dockerComposeBaseArgs(plan: TerminalBenchDockerWorkspacePlan): string[] {
  if (!plan.composeFile || !plan.composeProject) {
    throw new Error(`Terminal-Bench Docker Compose plan is missing compose file or project: ${plan.taskId}`);
  }
  dockerPositionalIdentifier(plan.composeProject, "Compose project");
  return [
    "compose",
    "-f",
    plan.composeFile,
    ...(plan.composeProjectDirectory ? ["--project-directory", plan.composeProjectDirectory] : []),
    "-p",
    plan.composeProject
  ];
}

function requiredComposePlanService(plan: TerminalBenchDockerWorkspacePlan): string {
  if (!plan.composeService) {
    throw new Error(`Terminal-Bench Docker Compose plan is missing a service: ${plan.taskId}`);
  }
  return dockerPositionalIdentifier(plan.composeService, "Compose service");
}

function resolveContainerPath(containerWorkdir: string, inputPath: string): string {
  const normalized = path.posix.normalize(
    inputPath.startsWith("/") ? inputPath : path.posix.join(containerWorkdir, inputPath)
  );
  if (normalized !== containerWorkdir && !normalized.startsWith(`${containerWorkdir}/`)) {
    throw new Error(`Container path escapes Terminal-Bench workdir: ${inputPath}`);
  }
  return normalized;
}

function dockerSafeName(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+/g, "")
    .replace(/[^a-z0-9]+$/g, "")
    .slice(0, 63);
  return normalized || "omega-tbench";
}

function dockerPositionalIdentifier(value: string, label: string): string {
  if (
    value.length === 0 ||
    value.trim() !== value ||
    value.startsWith("-") ||
    /[\u0000-\u0020\u007f]/.test(value)
  ) {
    throw new Error(`Invalid Docker ${label}: positional identifiers must be non-empty and must not be option-like or contain whitespace/control characters.`);
  }
  return value;
}

function dockerHostExecutable(value: string | undefined): string {
  if (value === undefined) {
    return "docker";
  }
  if (
    value.length === 0 ||
    value.trim() !== value ||
    !path.isAbsolute(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error("Invalid Docker executable: expected an absolute host path without whitespace at its edges or control characters.");
  }
  return path.resolve(value);
}

function dockerAbsoluteContainerPath(value: string, label: string): string {
  if (/\0|[\r\n]/.test(value) || !value.startsWith("/")) {
    throw new Error(`Invalid Docker ${label}: expected an absolute container path without control characters.`);
  }
  return path.posix.normalize(value);
}

function assertTerminalBenchDockerWorkspacePlanIdentifiers(plan: TerminalBenchDockerWorkspacePlan): void {
  dockerPositionalIdentifier(plan.containerName, "container name");
  dockerAbsoluteContainerPath(plan.containerWorkdir, "container workdir");
  if (plan.image !== undefined) {
    dockerPositionalIdentifier(plan.image, "image");
  }
  if (plan.composeProject !== undefined) {
    dockerPositionalIdentifier(plan.composeProject, "Compose project");
  }
  if (plan.composeService !== undefined) {
    dockerPositionalIdentifier(plan.composeService, "Compose service");
  }
  for (const service of plan.composeDependencyServices ?? []) {
    dockerPositionalIdentifier(service, "Compose dependency service");
  }
}

function assertTerminalBenchDockerVerificationPlanIdentifiers(
  plan: TerminalBenchDockerVerificationAttemptPlan
): void {
  dockerPositionalIdentifier(plan.sourceContainerName, "source container name");
  if (plan.sourceContainerId !== undefined) {
    dockerPositionalIdentifier(plan.sourceContainerId, "source container ID");
  }
  dockerPositionalIdentifier(plan.attemptContainerName, "verifier container name");
  dockerPositionalIdentifier(plan.snapshotContainerName, "snapshot container name");
  dockerPositionalIdentifier(plan.attemptImage, "verifier image");
  dockerPositionalIdentifier(plan.snapshotImage, "snapshot image");
  dockerPositionalIdentifier(plan.ownershipToken, "verifier ownership token");
}

function normalizeComposeDependencyServices(values: readonly string[] | undefined): readonly string[] {
  if (values === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const services: string[] = [];
  for (const value of values) {
    const service = dockerPositionalIdentifier(value, "Compose dependency service");
    if (!seen.has(service)) {
      seen.add(service);
      services.push(service);
    }
  }
  return services;
}

function normalizeComposeWaitTimeoutSec(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("Compose dependency wait timeout must be a positive integer number of seconds.");
  }
  return value;
}

function defaultTerminalBenchDockerImage(taskId: string): string {
  return `${dockerSafeName(`omega-tbench-${taskId}`)}:latest`;
}

function smokeTextOption(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) {
    throw new Error(`Invalid Docker smoke ${label}.`);
  }
  return trimmed;
}

function smokeContainerWorkdir(value: string): string {
  const trimmed = smokeTextOption(value, "container workdir");
  if (!trimmed.startsWith("/")) {
    throw new Error("Docker smoke container workdir must be absolute.");
  }
  return path.posix.normalize(trimmed);
}

interface HostCommand {
  readonly command: string;
  readonly args: string[];
  /** Positive values create a deadline; zero or omission is explicitly unbounded. */
  readonly timeoutMs?: number;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
  readonly onStdoutChunk?: (chunk: string) => void | Promise<void>;
  readonly onStderrChunk?: (chunk: string) => void | Promise<void>;
}

function envArgs(env?: Record<string, string>): string[] {
  if (!env) {
    return [];
  }

  return Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
}

/**
 * Did this `docker exec` fail because the container is gone (vs. the inner command failing)? A
 * destroyed/stopped container makes the daemon reject the exec with one of these messages BEFORE the
 * shell runs. Matched only when the cwd marker is absent (the inner bash never executed), so a normal
 * command that merely prints these words to stderr is not mistaken for container loss.
 */
export function isContainerLostResult(result: SandboxCommandResult): boolean {
  if (result.exitCode === 0) {
    return false;
  }
  const stderr = (result.stderr ?? "").toLowerCase();
  return (
    stderr.includes("no such container") ||
    stderr.includes("is not running") ||
    (stderr.includes("error response from daemon") && stderr.includes("container"))
  );
}

function sandboxRunCommandText(command: SandboxRunCommand): string {
  if (command.command === "bash" && command.args?.[0] === "-lc" && typeof command.args[1] === "string" && command.args.length === 2) {
    return command.args[1];
  }
  return [command.command, ...(command.args ?? [])].map(shellQuote).join(" ");
}

function sandboxRunCommandIntegrityText(commandText: string, env?: Record<string, string>, cwd?: string): string {
  const candidates = [commandText];
  if (cwd !== undefined) {
    candidates.push(`cwd=${cwd}`);
  }
  for (const [key, value] of Object.entries(env ?? {})) {
    candidates.push(`${key}=${value}`);
    const expanded = expandShellEnvReference(commandText, key, value);
    if (expanded !== commandText) {
      candidates.push(expanded);
    }
  }
  return candidates.join("\n");
}

function expandShellEnvReference(commandText: string, key: string, value: string): string {
  const escaped = escapeRegExp(key);
  return commandText
    .replace(new RegExp(`\\$\\{${escaped}\\}`, "g"), () => value)
    .replace(new RegExp(`\\$${escaped}\\b`, "g"), () => value);
}

function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function blockedBeforeExecution(
  violation: TerminalBenchBridgeIntegrityViolation
): TerminalBenchBridgeIntegrityViolation {
  return { ...violation, blockedBeforeExecution: true };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateSandboxCommandResult(result: SandboxCommandResult, maxBytes: number): SandboxCommandResult {
  return {
    ...result,
    stdout: truncateUtf8(result.stdout, maxBytes),
    stderr: truncateUtf8(result.stderr, maxBytes)
  };
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes <= maxBytes) {
    return value;
  }
  const prefix = Buffer.from(value, "utf8").subarray(0, Math.max(0, maxBytes - 80)).toString("utf8").replace(/\uFFFD+$/g, "");
  return `${prefix}\n[omega truncated ${bytes - Buffer.byteLength(prefix, "utf8")} bytes]`;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === "" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}

/** How long the output pipes may stay open after the local client exits before the call settles with what was read. */
const HOST_COMMAND_PIPE_DRAIN_AFTER_EXIT_MS = 250;

function runHostCommand(command: HostCommand): Promise<SandboxCommandResult> {
  return new Promise((resolve) => {
    if (command.signal?.aborted) {
      resolve({
        exitCode: 130,
        stdout: "",
        stderr: "Command cancelled before start.",
        timedOut: false,
        cancelled: true
      });
      return;
    }
    const child = spawn(command.command, command.args, {
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const observerPromises: Promise<void>[] = [];
    const scheduleForceKill = () => {
      if (forceKillTimer !== undefined) {
        return;
      }
      forceKillTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 2_000);
    };

    const timer = (command.timeoutMs ?? 0) > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          scheduleForceKill();
        }, command.timeoutMs)
      : undefined;
    const onAbort = () => {
      cancelled = true;
      child.kill("SIGTERM");
      scheduleForceKill();
    };
    command.signal?.addEventListener("abort", onAbort, { once: true });

    const clearTimers = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
      }
      command.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      stdout += text;
      notifyHostCommandOutputObserver(command.onStdoutChunk, text, observerPromises);
    });
    child.stderr.on("data", (chunk) => {
      const text = String(chunk);
      stderr += text;
      notifyHostCommandOutputObserver(command.onStderrChunk, text, observerPromises);
    });
    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      void Promise.allSettled(observerPromises).then(() => resolve({
        exitCode: cancelled ? 130 : 1,
        stdout,
        stderr: stderr || (cancelled ? "Command cancelled." : error.message),
        timedOut,
        ...(cancelled ? { cancelled: true } : {})
      }));
    });
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const settleWithCode = (code: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
      }
      clearTimers();
      void Promise.allSettled(observerPromises).then(() => resolve({
        exitCode: cancelled ? 130 : code ?? 1,
        stdout,
        stderr,
        timedOut,
        ...(cancelled ? { cancelled: true } : {})
      }));
    };
    // After the client exits, a background process may still hold the pipes open and `close` would wait for it. Give
    // the pipes a short bound to drain, then settle with what was read and stop capturing; that process keeps running.
    child.on("exit", (code) => {
      if (settled) {
        return;
      }
      // Output already buffered is read first: one more poll of the event loop before the call settles.
      drainTimer = setTimeout(() => setImmediate(() => {
        if (settled) {
          return;
        }
        settleWithCode(code);
        child.stdout.removeAllListeners("data");
        child.stderr.removeAllListeners("data");
        child.stdout.on("error", () => undefined);
        child.stderr.on("error", () => undefined);
        child.stdout.destroy();
        child.stderr.destroy();
      }), HOST_COMMAND_PIPE_DRAIN_AFTER_EXIT_MS);
    });
    child.on("close", settleWithCode);

    // `docker exec` can end without reading its input, for example when the container is gone. Its exit code is the
    // answer; a closed pipe with no listener would end the whole run.
    child.stdin.on("error", () => undefined);
    if (command.stdin !== undefined) {
      child.stdin.write(command.stdin);
    }
    child.stdin.end();
  });
}

function notifyHostCommandOutputObserver(
  observer: ((chunk: string) => void | Promise<void>) | undefined,
  chunk: string,
  observerPromises: Promise<void>[]
): void {
  if (observer === undefined) {
    return;
  }
  try {
    observerPromises.push(Promise.resolve(observer(chunk)).catch(() => undefined));
  } catch {
    // Observers are side-channel hooks; command stdout/stderr remain authoritative.
  }
}
