/**
 * @module docker-backend
 *
 * Frontier local OCI/Docker adapter implementing {@link HostedBackend} so the unified
 * {@link ManagedHostedSandbox} API spans ALL 5 backends (`omega`, `modal`, `e2b`, `daytona`, `docker`)
 * with full parity:
 * - Strict OCI isolation: `--network=none` default, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`,
 *   `--pids-limit`, `--cpus`, `--memory`, `--memory-swap` (swap disabled), `--ulimit nofile`.
 * - Real `spawn`-based execution with live `runStreaming` stdout/stderr chunking, `AbortSignal`
 *   cancellation + child kill, and accurate `serviceTimedOut` detection.
 * - Stdin-piped binary-safe `writeFile` / `readFile` (eliminates `ARG_MAX`/`E2BIG` truncation).
 * - Partial-boot rollback cleanup: if post-start readiness fails, container is immediately removed.
 * - Full lifecycle parity: `pause`, `resume`, `snapshot`, `listSnapshots`, `restoreSnapshot`, `fork`,
 *   `resize` (`docker update`), `getMetrics` (`docker stats`), `listSandboxes`, `getInfo`, `remove`.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type {
  HostedBackend,
  HostedRunRequest,
  HostedRunResult,
  HostedSandboxInfo,
  HostedSandboxMetrics,
  HostedSandboxResizeInput,
  HostedSandboxResizeResult,
  HostedSnapshotInfo,
  HostedStreamingRunRequest
} from "./backend.js";
import { HostedSandboxError } from "./errors.js";
import { assertEnvKey, shq } from "./shell.js";
import { hourlyComputeRateUsd } from "./warm-pool.js";

export interface DockerExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut?: boolean;
}

export interface DockerBackendOptions {
  /** OCI container image (default `node:22-bookworm-slim`). */
  readonly image?: string;
  /** Container network mode (`none` by default for airgapped security). */
  readonly network?: "none" | "bridge";
  /** CPU limit (e.g. `1`, `2`). Default `2`. */
  readonly cpus?: number;
  /** Memory limit in MiB (default `1024`). Swap is capped equal to memory (no swap escape). */
  readonly memoryMb?: number;
  /** PID limit inside container (default `256`). */
  readonly pidsLimit?: number;
  /** Open file descriptor soft:hard ulimit (default `"1024:2048"`). */
  readonly nofileLimit?: string;
  /** Optional docker CLI binary override (default `docker`). */
  readonly dockerBin?: string;
  /** Optional custom runner hook for deterministic tests without a Docker daemon. */
  readonly execDocker?: (
    args: readonly string[],
    input?: Buffer | string,
    timeoutMs?: number,
    options?: {
      readonly signal?: AbortSignal;
      readonly onOutput?: HostedStreamingRunRequest["onOutput"];
      readonly env?: Readonly<Record<string, string>>;
    }
  ) => Promise<DockerExecResult>;
}

const MAX_CAPTURED_BYTES = 16 * 1024 * 1024;
const MIN_DOCKER_CPU = 0.25;
const MAX_DOCKER_CPU = 128;
const MIN_DOCKER_MEMORY_MB = 64;
const MAX_DOCKER_MEMORY_MB = 524_288;
const MIN_DOCKER_FORK_COUNT = 1;
const MAX_DOCKER_FORK_COUNT = 16;

const DOCKER_CLI_ALLOWED_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "TMPDIR"
];

const DOCKER_CLI_RESERVED_EXEC_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "TMPDIR"
]);

/** Build a scrubbed environment for invoking the host `docker` CLI (never inherits unscrubbed host secrets). */
export function buildDockerCliEnv(
  extraEnv?: Readonly<Record<string, string>>,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env
): NodeJS.ProcessEnv {
  const clean = Object.create(null) as NodeJS.ProcessEnv;
  for (const key of DOCKER_CLI_ALLOWED_ENV_KEYS) {
    if (Object.hasOwn(hostEnv, key) && typeof hostEnv[key] === "string") {
      clean[key] = hostEnv[key];
    }
  }
  if (extraEnv !== undefined) {
    for (const [k, v] of Object.entries(extraEnv)) {
      const upper = k.toUpperCase();
      if (upper.startsWith("DOCKER_") || DOCKER_CLI_RESERVED_EXEC_ENV_KEYS.has(upper)) continue;
      clean[k] = v;
    }
  }
  return clean;
}

/** Real `spawn`-based Docker CLI runner with scrubbed CLI env, stdin piping, live streaming, AbortSignal kill, and timeout handling. */
function defaultSpawnDocker(
  dockerBin: string,
  args: readonly string[],
  input?: Buffer | string,
  timeoutMs = 60_000,
  options: {
    readonly signal?: AbortSignal;
    readonly onOutput?: HostedStreamingRunRequest["onOutput"];
    readonly env?: Readonly<Record<string, string>>;
  } = {}
): Promise<DockerExecResult> {
  return new Promise<DockerExecResult>((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(options.signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const child = spawn(dockerBin, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildDockerCliEnv(options.env)
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const killChild = (): void => {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }, 1500).unref();
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChild();
    }, Math.max(100, timeoutMs));

    options.signal?.addEventListener("abort", onAbort, { once: true });

    // A piece can end inside a character: each stream's decoder keeps that part for the next piece.
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const observe = (stream: "stdout" | "stderr", data: string): void => {
      if (options.onOutput === undefined || data === "") return;
      try { options.onOutput({ stream, data }); } catch { /* observer isolation */ }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_CAPTURED_BYTES) {
        const take = chunk.subarray(0, MAX_CAPTURED_BYTES - outBytes);
        outChunks.push(take);
        outBytes += take.length;
      }
      observe("stdout", decoders.stdout.write(chunk));
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_CAPTURED_BYTES) {
        const take = chunk.subarray(0, MAX_CAPTURED_BYTES - errBytes);
        errChunks.push(take);
        errBytes += take.length;
      }
      observe("stderr", decoders.stderr.write(chunk));
    });

    child.stdin.on("error", () => { /* ignore EPIPE if child exited early */ });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new HostedSandboxError(
        "spawn_failed",
        "unavailable",
        "docker",
        `Docker CLI invocation failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      ));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      observe("stdout", decoders.stdout.end());
      observe("stderr", decoders.stderr.end());
      resolve({
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        exitCode: timedOut ? 124 : (code ?? 1),
        ...(timedOut ? { timedOut: true } : {})
      });
    });

    if (input !== undefined) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function parseDockerMemBytes(token: string): number | undefined {
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([KMGTP]?i?B)$/iu.exec(token.trim());
  if (m === null) return undefined;
  const val = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  const mult: Record<string, number> = {
    b: 1,
    kb: 1e3, kib: 1024,
    mb: 1e6, mib: 1024 ** 2,
    gb: 1e9, gib: 1024 ** 3,
    tb: 1e12, tib: 1024 ** 4
  };
  return mult[unit] !== undefined ? Math.round(val * mult[unit]!) : undefined;
}

function assertValidDockerCpu(cpu: number): number {
  if (typeof cpu !== "number" || !Number.isFinite(cpu) || cpu < MIN_DOCKER_CPU || cpu > MAX_DOCKER_CPU) {
    throw new HostedSandboxError(
      "invalid_command",
      "bad_request",
      "docker",
      `Invalid Docker sandbox cpu limit: expected finite number in ${MIN_DOCKER_CPU}..${MAX_DOCKER_CPU}, got ${String(cpu)}.`
    );
  }
  return cpu;
}

function assertValidDockerMemoryMb(memoryMb: number): number {
  if (
    typeof memoryMb !== "number" ||
    !Number.isFinite(memoryMb) ||
    !Number.isInteger(memoryMb) ||
    memoryMb < MIN_DOCKER_MEMORY_MB ||
    memoryMb > MAX_DOCKER_MEMORY_MB
  ) {
    throw new HostedSandboxError(
      "invalid_command",
      "bad_request",
      "docker",
      `Invalid Docker sandbox memoryMb limit: expected integer in ${MIN_DOCKER_MEMORY_MB}..${MAX_DOCKER_MEMORY_MB}, got ${String(memoryMb)}.`
    );
  }
  return memoryMb;
}

/** Create a local OCI/Docker {@link HostedBackend} with hardened defaults and full lifecycle parity. */
export function createDockerBackend(options: DockerBackendOptions = {}): HostedBackend {
  const image = Object.hasOwn(options, "image") ? (options.image ?? "node:22-bookworm-slim") : "node:22-bookworm-slim";
  const network = Object.hasOwn(options, "network") ? (options.network ?? "none") : "none";
  const cpus = options.cpus !== undefined ? assertValidDockerCpu(options.cpus) : 2;
  const memoryMb = options.memoryMb !== undefined ? assertValidDockerMemoryMb(options.memoryMb) : 1024;
  const pidsLimit = Math.max(16, Math.floor(options.pidsLimit ?? 256));
  const nofileLimit = options.nofileLimit ?? "1024:2048";
  const dockerBin = options.dockerBin ?? "docker";
  const runDocker = options.execDocker ?? ((args, input, timeoutMs, opts) => defaultSpawnDocker(dockerBin, args, input, timeoutMs, opts));

  // Track snapshots, active resource profiles, and per-sandbox resize serialization locks.
  const snapshotsBySandbox = new Map<string, Map<string, { info: HostedSnapshotInfo; imageRef: string }>>();
  const profilesBySandbox = new Map<string, { cpu: number; memoryMb: number }>();
  const resizeLocks = new Map<string, Promise<void>>();

  const withResizeLock = async <T>(sandboxId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = resizeLocks.get(sandboxId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next);
    resizeLocks.set(sandboxId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (resizeLocks.get(sandboxId) === tail) {
        resizeLocks.delete(sandboxId);
      }
    }
  };

  const startContainerFromImage = async (targetImage: string): Promise<string> => {
    const id = `omega-sbx-docker-${randomBytes(6).toString("hex")}`;
    const args = [
      "run", "-d",
      "--name", id,
      "--label", "omega.sandbox.owner=omega",
      "--user", "1000:1000",
      "--network", network,
      "--cpus", String(cpus),
      "--memory", `${memoryMb}m`,
      "--memory-swap", `${memoryMb}m`,
      "--pids-limit", String(pidsLimit),
      "--ulimit", `nofile=${nofileLimit}`,
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=256m",
      "--tmpfs", "/workspace:rw,nosuid,nodev,size=512m",
      "-w", "/workspace",
      targetImage,
      "sh", "-c", "sleep infinity"
    ];
    const res = await runDocker(args, undefined, 60_000);
    if (res.exitCode !== 0) {
      // Partial-boot rollback: ensure no created-but-failed container lingers.
      await runDocker(["rm", "-f", id], undefined, 10_000).catch(() => undefined);
      throw new HostedSandboxError("spawn_failed", "unavailable", "docker", `Failed to start Docker sandbox: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    profilesBySandbox.set(id, { cpu: cpus, memoryMb });
    return id;
  };

  const runExecImpl = async (sandboxId: string, request: HostedStreamingRunRequest): Promise<HostedRunResult> => {
    const envArgs: string[] = [];
    const execEnv: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(request.env)) {
      assertEnvKey(k);
      const upper = k.toUpperCase();
      if (upper.startsWith("DOCKER_") || DOCKER_CLI_RESERVED_EXEC_ENV_KEYS.has(upper)) {
        throw new HostedSandboxError(
          "invalid_command",
          "bad_request",
          "docker",
          `Disallowed environment variable name for Docker exec: ${JSON.stringify(k)}`
        );
      }
      // Pass KEY name only on argv; value is passed strictly via scrubbed child CLI env (never in /proc/<pid>/cmdline).
      envArgs.push("-e", k);
      execEnv[k] = v;
    }

    const execTag = randomBytes(8).toString("hex");
    const pgidFile = `/tmp/.omega-pgid-${execTag}`;
    const wrappedScript = `printf '%s' "$$" > ${shq(pgidFile)} 2>/dev/null; trap 'rm -f ${shq(pgidFile)}' EXIT; ${request.script}`;

    const killInContainerProcessGroup = async (): Promise<void> => {
      const killScript = [
        `p=$(cat ${shq(pgidFile)} 2>/dev/null || true)`,
        `rm -f ${shq(pgidFile)} 2>/dev/null || true`,
        `case "$p" in ''|*[!0-9]*) exit 0 ;; esac`,
        `if [ "$p" -gt 1 ]; then kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true; sleep 1; kill -KILL -- -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null || true; fi`
      ].join("; ");
      await runDocker(["exec", sandboxId, "sh", "-c", killScript], undefined, 5_000).catch(() => undefined);
    };

    try {
      const res = await runDocker(
        ["exec", ...envArgs, sandboxId, "sh", "-c", wrappedScript],
        undefined,
        Math.max(1_000, request.timeoutSec * 1000),
        {
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
          ...(request.onOutput !== undefined ? { onOutput: request.onOutput } : {}),
          ...(Object.keys(execEnv).length > 0 ? { env: execEnv } : {})
        }
      );
      if (res.timedOut === true) {
        await killInContainerProcessGroup();
      }
      return {
        exitCode: res.exitCode,
        output: res.stdout + res.stderr,
        ...(res.timedOut === true ? { serviceTimedOut: true } : {})
      };
    } catch (error) {
      if (request.signal?.aborted === true) {
        await killInContainerProcessGroup();
      }
      throw error;
    }
  };

  const backend: HostedBackend = {
    service: "docker",
    networkBlocked: network === "none",

    async create(): Promise<string> {
      return startContainerFromImage(image);
    },

    run(sandboxId: string, request: HostedRunRequest): Promise<HostedRunResult> {
      return runExecImpl(sandboxId, request);
    },

    runStreaming: runExecImpl,

    async writeFile(sandboxId: string, filePath: string, bytes: Uint8Array): Promise<void> {
      // Pipe base64 payload over stdin (`docker exec -i`) so arbitrarily large binaries never hit ARG_MAX/E2BIG.
      const b64 = Buffer.from(bytes).toString("base64");
      const script = `mkdir -p -- "$(dirname -- ${shq(filePath)})" && base64 -d > ${shq(filePath)}`;
      const res = await runDocker(["exec", "-i", sandboxId, "sh", "-c", script], b64, 60_000);
      if (res.exitCode !== 0) {
        throw new HostedSandboxError("invalid_command", "api_error", "docker", `Failed to write ${filePath}: ${res.stderr.trim()}`);
      }
    },

    async readFile(sandboxId: string, filePath: string): Promise<Uint8Array> {
      const res = await runDocker(
        ["exec", sandboxId, "sh", "-c", `base64 -w 0 -- ${shq(filePath)} 2>/dev/null || base64 -- ${shq(filePath)}`],
        undefined,
        60_000
      );
      if (res.exitCode !== 0) {
        throw new HostedSandboxError("invalid_command", "api_error", "docker", `Failed to read ${filePath}: ${res.stderr.trim()}`);
      }
      return Uint8Array.from(Buffer.from(res.stdout.replace(/\s+/gu, ""), "base64"));
    },

    async pause(sandboxId: string): Promise<void> {
      const res = await runDocker(["pause", sandboxId], undefined, 15_000);
      if (res.exitCode !== 0) {
        throw new HostedSandboxError("spawn_failed", "api_error", "docker", `Failed to pause Docker sandbox ${sandboxId}: ${res.stderr.trim()}`);
      }
    },

    async resume(sandboxId: string): Promise<void> {
      const res = await runDocker(["unpause", sandboxId], undefined, 15_000);
      if (res.exitCode !== 0) {
        throw new HostedSandboxError("spawn_failed", "api_error", "docker", `Failed to resume Docker sandbox ${sandboxId}: ${res.stderr.trim()}`);
      }
    },

    async snapshot(sandboxId: string, snapOpts = {}): Promise<HostedSnapshotInfo> {
      const snapId = `snap-${randomBytes(6).toString("hex")}`;
      const imageRef = `omega-sbx-snap:${snapId}`;
      const res = await runDocker(
        [
          "commit",
          "--change", "LABEL omega.sandbox.snapshot=1",
          "--change", "LABEL omega.sandbox.owner=omega",
          sandboxId,
          imageRef
        ],
        undefined,
        60_000
      );
      if (res.exitCode !== 0) {
        throw new HostedSandboxError("spawn_failed", "api_error", "docker", `Failed to snapshot Docker sandbox ${sandboxId}: ${res.stderr.trim()}`);
      }
      const sizeRes = await runDocker(["image", "inspect", "--format", "{{.Size}}", imageRef], undefined, 10_000).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
      const parsedSize = sizeRes.exitCode === 0 ? Number.parseInt(sizeRes.stdout.trim(), 10) : NaN;
      const info: HostedSnapshotInfo = {
        id: snapId,
        sandboxId,
        ...(snapOpts.name !== undefined ? { name: snapOpts.name } : {}),
        createdAt: new Date().toISOString(),
        ...(Number.isFinite(parsedSize) && parsedSize >= 0 ? { sizeBytes: parsedSize } : {})
      };
      let map = snapshotsBySandbox.get(sandboxId);
      if (map === undefined) { map = new Map(); snapshotsBySandbox.set(sandboxId, map); }
      map.set(snapId, { info, imageRef });
      return info;
    },

    async listSnapshots(sandboxId: string): Promise<readonly HostedSnapshotInfo[]> {
      const map = snapshotsBySandbox.get(sandboxId);
      return map === undefined ? [] : [...map.values()].map((entry) => entry.info);
    },

    async restoreSnapshot(sandboxId: string, snapshotId: string): Promise<string> {
      const entry = snapshotsBySandbox.get(sandboxId)?.get(snapshotId);
      if (entry === undefined) {
        throw new HostedSandboxError("invalid_workspace", "not_found", "docker", `Snapshot ${snapshotId} not found for sandbox ${sandboxId}.`);
      }
      return startContainerFromImage(entry.imageRef);
    },

    async fork(sandboxId: string, forkOpts = {}): Promise<readonly string[]> {
      const count = forkOpts.count ?? 1;
      if (
        typeof count !== "number" ||
        !Number.isInteger(count) ||
        count < MIN_DOCKER_FORK_COUNT ||
        count > MAX_DOCKER_FORK_COUNT
      ) {
        throw new HostedSandboxError(
          "invalid_command",
          "bad_request",
          "docker",
          `Invalid Docker sandbox fork count: expected integer in ${MIN_DOCKER_FORK_COUNT}..${MAX_DOCKER_FORK_COUNT}, got ${String(count)}.`
        );
      }
      const createdImplicitSnapshot = forkOpts.snapshotId === undefined;
      const snapshotId = forkOpts.snapshotId ?? (await backend.snapshot!(sandboxId, { ...(forkOpts.name !== undefined ? { name: forkOpts.name } : {}) })).id;
      const created: string[] = [];
      try {
        for (let i = 0; i < count; i += 1) {
          created.push(await backend.restoreSnapshot!(sandboxId, snapshotId));
        }
        return created;
      } catch (error) {
        await Promise.all(created.map((id) => backend.remove(id).catch(() => undefined)));
        if (createdImplicitSnapshot) {
          const snapEntry = snapshotsBySandbox.get(sandboxId)?.get(snapshotId);
          snapshotsBySandbox.get(sandboxId)?.delete(snapshotId);
          if (snapEntry !== undefined) {
            await runDocker(["rmi", "-f", snapEntry.imageRef], undefined, 10_000).catch(() => undefined);
          }
        }
        throw error;
      }
    },

    async resize(sandboxId: string, input: HostedSandboxResizeInput): Promise<HostedSandboxResizeResult> {
      const validatedCpu = input.cpu !== undefined ? assertValidDockerCpu(input.cpu) : undefined;
      const validatedMem = input.memoryMb !== undefined ? assertValidDockerMemoryMb(input.memoryMb) : undefined;
      return withResizeLock(sandboxId, async () => {
        const started = Date.now();
        const prev = profilesBySandbox.get(sandboxId) ?? { cpu: cpus, memoryMb };
        const nextCpu = validatedCpu ?? prev.cpu;
        const nextMem = validatedMem ?? prev.memoryMb;
        const res = await runDocker(
          ["update", "--cpus", String(nextCpu), "--memory", `${nextMem}m`, "--memory-swap", `${nextMem}m`, sandboxId],
          undefined,
          15_000
        );
        if (res.exitCode !== 0) {
          throw new HostedSandboxError("spawn_failed", "api_error", "docker", `Failed to resize Docker sandbox ${sandboxId}: ${res.stderr.trim()}`);
        }
        profilesBySandbox.set(sandboxId, { cpu: nextCpu, memoryMb: nextMem });
        const direction =
          nextCpu > prev.cpu || nextMem > prev.memoryMb ? "upscale"
            : nextCpu < prev.cpu || nextMem < prev.memoryMb ? "downscale"
              : "unchanged";
        return {
          sandboxId,
          previous: { cpu: prev.cpu, memoryMb: prev.memoryMb },
          current: { cpu: nextCpu, memoryMb: nextMem },
          direction,
          transitionEpochSec: Math.floor(Date.now() / 1000),
          resizeDurationMs: Date.now() - started,
          statePreserved: true,
          hourlyRateUsd: Math.round(hourlyComputeRateUsd({ vcpu: nextCpu, memoryGib: nextMem / 1024 }) * 1_000_000) / 1_000_000
        };
      });
    },

    async getMetrics(sandboxId: string): Promise<HostedSandboxMetrics> {
      const res = await runDocker(
        ["stats", "--no-stream", "--format", "{{.CPUPerc}}|{{.MemUsage}}", sandboxId],
        undefined,
        10_000
      );
      if (res.exitCode !== 0) {
        throw new HostedSandboxError("spawn_failed", "api_error", "docker", `Failed to inspect Docker metrics for ${sandboxId}.`);
      }
      const [cpuStr = "", memStr = ""] = res.stdout.trim().split("|");
      const cpuPercent = Number.parseFloat(cpuStr.replace("%", ""));
      const [usedStr = "", limitStr = ""] = memStr.split("/");
      const memoryUsedBytes = parseDockerMemBytes(usedStr);
      const memoryLimitBytes = parseDockerMemBytes(limitStr);
      return {
        sandboxId,
        ...(Number.isFinite(cpuPercent) ? { cpuPercent } : {}),
        ...(memoryUsedBytes !== undefined ? { memoryUsedBytes } : {}),
        ...(memoryLimitBytes !== undefined ? { memoryLimitBytes } : {}),
        sampledAt: new Date().toISOString()
      };
    },

    async getInfo(sandboxId: string): Promise<HostedSandboxInfo> {
      const res = await runDocker(["inspect", "--format", "{{.State.Status}}", sandboxId], undefined, 10_000);
      return {
        id: sandboxId,
        service: "docker",
        state: res.exitCode === 0 ? res.stdout.trim() || "running" : "unknown",
        isolationStatement: "Local OCI container (--cap-drop=ALL, no-new-privileges, --memory-swap locked, --pids-limit)"
      };
    },

    async listSandboxes(): Promise<readonly HostedSandboxInfo[]> {
      const res = await runDocker(
        ["ps", "-a", "--filter", "label=omega.sandbox.owner=omega", "--format", "{{.Names}}|{{.State}}"],
        undefined,
        10_000
      );
      if (res.exitCode !== 0) return [];
      return res.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => {
          const [id = "", state = "unknown"] = line.split("|");
          return { id, service: "docker", state };
        });
    },

    async remove(sandboxId: string): Promise<void> {
      profilesBySandbox.delete(sandboxId);
      resizeLocks.delete(sandboxId);
      const snaps = snapshotsBySandbox.get(sandboxId);
      snapshotsBySandbox.delete(sandboxId);
      await runDocker(["rm", "-f", sandboxId], undefined, 15_000).catch(() => undefined);
      if (snaps !== undefined) {
        for (const entry of snaps.values()) {
          await runDocker(["rmi", "-f", entry.imageRef], undefined, 10_000).catch(() => undefined);
        }
      }
    }
  };
  void createHash;
  return backend;
}
