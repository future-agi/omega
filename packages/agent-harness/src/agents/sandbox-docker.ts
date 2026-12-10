import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildCliEnv } from "@omega/core";
import type { OmegaAgentSandboxBackend, OmegaAgentSandboxRunRequest, OmegaAgentSandboxRunResult } from "./extension-types.js";
import { STAGE_MARKER } from "./sandbox-stage.js";

/** Exit code the in-container preamble uses when the staged snapshot is not what the runtime mounted. */
export const STAGE_NOT_VISIBLE_EXIT = 97;

export interface DockerSandboxBackendOptions {
  /** Image with `/bin/sh`, such as `alpine:3.21`. It must already be present or pullable by the runtime. */
  readonly image: string;
  /** The container CLI: an absolute path, or `docker` found on PATH. Default `docker`. */
  readonly binaryPath?: string;
  /** `--memory` and `--memory-swap`. Default `512m`. */
  readonly memory?: string;
  /** `--cpus`. Default `1`. */
  readonly cpus?: string;
  /** `--pids-limit`. Default 128. */
  readonly pidsLimit?: number;
  /** Container name prefix, so a host can find and clean its own containers. Default `omega-agents`. */
  readonly namePrefix?: string;
}

const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._\/:@-]{0,254}$/;
const IMAGE_DIGEST = /@sha256:[a-f0-9]{64}$/;
const PREFIX = /^[a-z0-9][a-z0-9-]{0,31}$/;

function capped(limit: number) {
  const chunks: Buffer[] = [];
  let size = 0, truncated = false;
  return {
    push(chunk: Buffer) {
      if (size >= limit) { truncated = true; return; }
      const take = chunk.subarray(0, limit - size); chunks.push(take); size += take.byteLength;
      if (take.byteLength < chunk.byteLength) truncated = true;
    },
    get truncated() { return truncated; },
    text: () => Buffer.concat(chunks).toString("utf8")
  };
}

/** One bounded CLI call (kill, rm, version): scrubbed environment, never a shell. */
function cli(binary: string, args: readonly string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(binary, [...args], { env: buildCliEnv([]), stdio: ["ignore", "pipe", "pipe"] });
    const out = capped(16_000), err = capped(16_000);
    child.stdout.on("data", (c: Buffer) => out.push(c)); child.stderr.on("data", (c: Buffer) => err.push(c));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout: "", stderr: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout: out.text(), stderr: err.text() }); });
  });
}

/** True when the runtime answers with a server version within `timeoutMs`. */
export async function dockerSandboxAvailable(binaryPath = "docker", timeoutMs = 20_000): Promise<boolean> {
  const result = await cli(binaryPath, ["version", "--format", "{{.Server.Version}}"], timeoutMs);
  return result.code === 0 && result.stdout.trim().length > 0;
}

/**
 * The OSS Docker isolation backend for `sandbox_shell`. Every command runs in a fresh container with
 * `--network none`, a read-only root filesystem, all capabilities dropped, no-new-privileges, pid/memory/CPU
 * caps, the host user's uid, `HOME=/tmp` and no other environment. The staged snapshot is mounted read-only at
 * `/workspace` and only the output directory is writable. A cancel or timeout kills the container by the
 * immutable id the runtime wrote to `--cidfile`. There is no option that turns the network on.
 */
export function dockerSandboxBackend(options: DockerSandboxBackendOptions): OmegaAgentSandboxBackend {
  if (typeof options?.image !== "string" || !IMAGE.test(options.image)) throw new Error("docker sandbox image must be an image reference such as alpine:3.21");
  if (!IMAGE_DIGEST.test(options.image)) {
    console.warn(`omega-agents: Docker sandbox image ${options.image} is tag-only; pin it to image@sha256:<digest> for reproducible execution.`);
  }
  const binary = options.binaryPath ?? "docker";
  if (binary !== "docker" && !path.isAbsolute(binary)) throw new Error("docker sandbox binaryPath must be absolute");
  const prefix = options.namePrefix ?? "omega-agents";
  if (!PREFIX.test(prefix)) throw new Error("docker sandbox namePrefix must be 1-32 of a-z, 0-9 or '-'");
  const memory = options.memory ?? "512m", cpus = options.cpus ?? "1", pids = options.pidsLimit ?? 128;
  if (!/^[0-9]+[kmg]$/.test(memory) || !/^[0-9]+(\.[0-9]+)?$/.test(cpus) || !Number.isSafeInteger(pids) || pids < 16 || pids > 4096) throw new Error("docker sandbox memory, cpus or pidsLimit is invalid");
  const user = typeof process.getuid === "function" && typeof process.getgid === "function" ? [`--user`, `${process.getuid()}:${process.getgid()}`] : [];

  return Object.freeze({
    kind: "docker", networkDisabled: true as const,
    description: `Docker container (${options.image}): network none, read-only snapshot, writable output directory, ${memory} memory, ${cpus} CPU, ${pids} pids.`,
    async run(request: OmegaAgentSandboxRunRequest): Promise<OmegaAgentSandboxRunResult> {
      request.signal.throwIfAborted();
      const name = `${prefix}-${randomBytes(6).toString("hex")}`;
      const cidfile = path.join(path.dirname(request.stagedRoot), "container.cid");
      // The preamble refuses to run anything unless the mount is the snapshot staged for THIS call, and bounds
      // the command inside the container too, so a host killed mid-command cannot leave it running past its limit.
      const seconds = Math.ceil(request.timeoutMs / 1000) + 1;
      const preamble = `[ "$(cat /workspace/${STAGE_MARKER} 2>/dev/null)" = "${request.stageNonce}" ] || { echo "omega-agents: the staged workspace is not visible inside the container" >&2; exit ${STAGE_NOT_VISIBLE_EXIT}; }; ` +
        `if command -v timeout >/dev/null 2>&1; then exec timeout -s KILL ${seconds} /bin/sh -c "$1"; else exec /bin/sh -c "$1"; fi`;
      // --init: the shell is not PID 1, so the in-container `timeout` can actually kill it.
      const args = ["run", "--rm", "--init", "--cidfile", cidfile, "--name", name, "--label", "omega.agents.sandbox=1",
        "--network", "none", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--pids-limit", String(pids), "--memory", memory, "--memory-swap", memory, "--cpus", cpus,
        ...user, "--env", "HOME=/tmp", "--env", "LANG=C.UTF-8",
        "-v", `${request.stagedRoot}:/workspace:ro`, "-v", `${request.outputHostDir}:/workspace/${request.outputDir}:rw`,
        "-w", "/workspace", "--entrypoint", "/bin/sh", options.image, "-c", preamble, "omega-agents-sandbox", request.command];
      const stdout = capped(request.maxOutputBytes), stderr = capped(request.maxOutputBytes);
      let timedOut = false, cancelled = false, killing: Promise<void> | undefined;
      const child = spawn(binary, args, { env: buildCliEnv([]), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
      // Kill by the immutable container id (never a name another container could take), then the CLI itself.
      const kill = () => killing ??= (async () => {
        let id = "";
        for (let i = 0; i < 40 && !/^[0-9a-f]{64}$/.test(id); i++) {
          id = (await readFile(cidfile, "utf8").catch(() => "")).trim();
          if (!/^[0-9a-f]{64}$/.test(id)) await new Promise((r) => setTimeout(r, 50));
        }
        if (/^[0-9a-f]{64}$/.test(id)) { await cli(binary, ["kill", id], 10_000); await cli(binary, ["rm", "-f", id], 10_000); }
        try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      })();
      const onAbort = () => { cancelled = true; void kill(); };
      request.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; void kill(); }, request.timeoutMs);
      child.stdout.on("data", (c: Buffer) => stdout.push(c)); child.stderr.on("data", (c: Buffer) => stderr.push(c));
      const exitCode = await new Promise<number>((resolve, reject) => {
        child.on("error", (error) => reject(new Error(`docker sandbox could not start ${binary}: ${error.message}`)));
        child.on("close", (code, signal) => resolve(code ?? (signal ? 137 : 1)));
      }).finally(() => { clearTimeout(timer); request.signal.removeEventListener("abort", onAbort); });
      await killing;
      if (!cancelled && !timedOut && exitCode === 125) {
        throw new Error(`docker sandbox could not start the container: ${stderr.text().trim().slice(0, 1000)}`);
      }
      if (exitCode === STAGE_NOT_VISIBLE_EXIT && /staged workspace is not visible/.test(stderr.text())) {
        throw new Error(`the container runtime cannot see the staged workspace under ${path.dirname(request.stagedRoot)}; keep the workspace in a directory the runtime shares (for Colima or Docker Desktop, under your home directory)`);
      }
      return { exitCode, stdout: stdout.text(), stderr: stderr.text(), timedOut, cancelled, truncated: stdout.truncated || stderr.truncated };
    }
  });
}
