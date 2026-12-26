/**
 * @module harness-os/machine/command-driver
 *
 * THE MULTI-CLOUD SEAM. A {@link MachineDriver} that delegates every verb to an operator-supplied
 * executable speaking {@link OMEGA_MACHINE_PROVISIONER_PROTOCOL}: one JSON request on stdin, one
 * JSON response on stdout.
 *
 * WHY A COMMAND AND NOT AN SDK. Vendoring an AWS/GCP/Fly/Firecracker SDK into this repository would
 * buy one cloud and cost a permanent dependency, a credential surface, and a release cadence we do
 * not control - repeated per cloud. A 40-line script per backend costs none of that, can be written
 * by an operator we will never meet, runs under their own credentials, and is provable here against
 * a fixture. The same idea CNI and CSI use, for the same reason.
 *
 * WHAT THIS MODULE GUARANTEES REGARDLESS OF THE SCRIPT BEHIND IT:
 *   1. The child NEVER receives a blanket `process.env` spread - a fixed minimal base plus an
 *      explicit allowlist plus named passthrough keys. A credential the operator did not name is
 *      structurally absent.
 *   2. A hung provisioner cannot hang the control plane: at `timeoutMs` the child's process GROUP
 *      gets SIGTERM then SIGKILL, so a script that spawns `terraform` and ignores signals still dies.
 *   3. A firehose provisioner cannot OOM the parent: stdout/stderr are capped incrementally.
 *   4. A malformed or wrong-protocol response is a TYPED refusal, never a silently-accepted machine.
 *      A provisioner that returns garbage must not be able to make us believe a VM exists.
 */
import { spawn } from "node:child_process";

import {
  MachineError,
  OMEGA_MACHINE_PROVISIONER_PROTOCOL,
  machineIdentifier,
  validateMachineSpec,
  type MachineDriver,
  type MachineHandle,
  type MachineIsolationClass,
  type MachineProbe,
  type MachineProvisionRequest
} from "./types.js";

/** Host env keys always forwarded so an interpreter and a cloud CLI can resolve at all. */
const MINIMAL_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "SystemRoot", "WINDIR"] as const;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const KILL_GRACE_MS = 2_000;

export interface CommandMachineDriverOptions {
  /** Executable to invoke. Resolved by the OS; give an absolute path in production. */
  readonly command: string;
  readonly args?: readonly string[];
  /** Working directory for the provisioner. */
  readonly cwd?: string;
  /** What this backend's boundary actually is. Do not inflate it; it is read as a security claim. */
  readonly isolationClass: MachineIsolationClass;
  /** Driver name surfaced in records and errors. */
  readonly kind?: string;
  /** Explicit, non-secret configuration for the child. */
  readonly env?: Readonly<Record<string, string>>;
  /** Named host env keys to forward (e.g. `AWS_PROFILE`). Never a blanket spread. */
  readonly envPassthrough?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

/** One request sent to a provisioner on stdin. */
export interface ProvisionerRequestMessage {
  readonly protocol: typeof OMEGA_MACHINE_PROVISIONER_PROTOCOL;
  readonly verb: "provision" | "probe" | "terminate" | "list";
  readonly machineId?: string;
  readonly ownershipNonce?: string;
  readonly spec?: unknown;
  readonly handle?: unknown;
}

/** Build the multi-cloud command driver. */
export function createCommandMachineDriver(options: CommandMachineDriverOptions): MachineDriver {
  const command = requireNonEmpty(options.command, "command");
  const kind = options.kind === undefined ? "command" : machineIdentifier(options.kind, "kind");
  const isolationClass = options.isolationClass;
  if (isolationClass !== "process" && isolationClass !== "container" && isolationClass !== "vm") {
    throw new MachineError("invalid_options", "isolationClass must be 'process', 'container' or 'vm'.");
  }
  const timeoutMs = positive(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs");
  const maxOutputBytes = positive(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes");

  async function call(message: ProvisionerRequestMessage, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const result = await runProvisioner({
      command,
      args: options.args ?? [],
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: buildEnv(options.env, options.envPassthrough),
      stdin: `${JSON.stringify(message)}\n`,
      timeoutMs,
      maxOutputBytes,
      ...(signal !== undefined ? { signal } : {})
    });
    return parseResponse(message.verb, result, command);
  }

  return {
    kind,
    isolationClass,

    async provision(request: MachineProvisionRequest): Promise<MachineHandle> {
      const machineId = machineIdentifier(request.machineId, "machineId");
      const spec = validateMachineSpec(request.spec);
      const response = await call(
        {
          protocol: OMEGA_MACHINE_PROVISIONER_PROTOCOL,
          verb: "provision",
          machineId,
          ownershipNonce: machineIdentifier(request.ownershipNonce, "ownershipNonce"),
          spec
        },
        request.signal
      );
      return readHandle(response["handle"], machineId, command);
    },

    async probe(handle: MachineHandle): Promise<MachineProbe> {
      const response = await call({
        protocol: OMEGA_MACHINE_PROVISIONER_PROTOCOL,
        verb: "probe",
        machineId: handle.machineId,
        handle
      });
      const probe = response["probe"];
      if (probe === null || typeof probe !== "object") {
        throw protocolViolation(command, "probe", "response.probe must be an object");
      }
      const record = probe as Record<string, unknown>;
      return {
        running: record["running"] === true,
        exists: record["exists"] !== false,
        ...(typeof record["detail"] === "string" ? { detail: record["detail"] } : {})
      };
    },

    async terminate(handle: MachineHandle): Promise<void> {
      // Idempotent by contract: a provisioner that reports success for an already-gone machine is
      // behaving correctly, and one that errors on it would make cleanup unreliable.
      await call({
        protocol: OMEGA_MACHINE_PROVISIONER_PROTOCOL,
        verb: "terminate",
        machineId: handle.machineId,
        handle
      });
    },

    async listOwned(ownershipNonce: string): Promise<readonly MachineHandle[]> {
      const response = await call({
        protocol: OMEGA_MACHINE_PROVISIONER_PROTOCOL,
        verb: "list",
        ownershipNonce: machineIdentifier(ownershipNonce, "ownershipNonce")
      });
      const handles = response["handles"];
      if (!Array.isArray(handles)) {
        throw protocolViolation(command, "list", "response.handles must be an array");
      }
      return handles.map((entry, index) => {
        const record = entry as Record<string, unknown> | null;
        const machineId = typeof record?.["machineId"] === "string" ? (record["machineId"] as string) : "";
        if (machineId.length === 0) {
          throw protocolViolation(command, "list", `handles[${index}].machineId must be a non-empty string`);
        }
        return readHandle(entry, machineId, command);
      });
    }
  };
}

function readHandle(value: unknown, machineId: string, command: string): MachineHandle {
  if (value === null || typeof value !== "object") {
    throw protocolViolation(command, "provision", "response.handle must be an object");
  }
  const record = value as Record<string, unknown>;
  const providerRef = record["providerRef"];
  if (typeof providerRef !== "string" || providerRef.trim().length === 0) {
    // Without a provider reference we could never terminate it again - that is a leaked machine, and
    // accepting the response would mean paying for something we cannot find.
    throw protocolViolation(command, "provision", "response.handle.providerRef must be a non-empty string");
  }
  return {
    machineId,
    providerRef,
    running: record["running"] !== false,
    ...(typeof record["endpoint"] === "string" ? { endpoint: record["endpoint"] } : {})
  };
}

function parseResponse(verb: string, result: ProvisionerResult, command: string): Record<string, unknown> {
  if (result.timedOut) {
    throw new MachineError(
      "provision_failed",
      `Provisioner '${command}' verb '${verb}' timed out and its process group was killed.`,
      { detail: truncate(result.stderr) }
    );
  }
  if (result.spawnFailed) {
    throw new MachineError("driver_unavailable", `Provisioner '${command}' could not be started.`, {
      detail: truncate(result.stderr)
    });
  }
  const text = result.stdout.trim();
  if (text.length === 0) {
    throw protocolViolation(command, verb, `no stdout (exit ${result.exitCode}): ${truncate(result.stderr)}`);
  }
  let parsed: unknown;
  try {
    // Tolerate leading log lines: the LAST non-empty line is the response document.
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    parsed = JSON.parse(lines[lines.length - 1] as string);
  } catch {
    throw protocolViolation(command, verb, `stdout is not JSON: ${truncate(text)}`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw protocolViolation(command, verb, "response must be a JSON object");
  }
  const response = parsed as Record<string, unknown>;
  if (response["protocol"] !== OMEGA_MACHINE_PROVISIONER_PROTOCOL) {
    throw protocolViolation(
      command,
      verb,
      `response.protocol must be '${OMEGA_MACHINE_PROVISIONER_PROTOCOL}', got '${String(response["protocol"])}'`
    );
  }
  if (response["ok"] !== true) {
    const error = response["error"] as Record<string, unknown> | undefined;
    if (verb === "provision" && (error?.["code"] === "image_missing" || error?.["code"] === "root_user_refused")) {
      // The message names the image and how to build it, or the user that is needed; the provisioner's own path is no next step, so it is left out.
      const code = error["code"];
      throw new MachineError("provision_failed", String(error["message"] ?? (code === "image_missing" ? "The machine image is missing." : "The machine needs a non-root user.")), { detail: code });
    }
    throw new MachineError(
      verb === "terminate" ? "terminate_failed" : "provision_failed",
      `Provisioner '${command}' refused verb '${verb}': ${String(error?.["message"] ?? "no message")}`,
      { detail: String(error?.["code"] ?? "no code") }
    );
  }
  if (result.exitCode !== 0) {
    // A response that says ok:true while exiting non-zero is self-contradictory; refuse it rather
    // than pick whichever half we prefer.
    throw protocolViolation(command, verb, `response says ok:true but the process exited ${result.exitCode}`);
  }
  return response;
}

function protocolViolation(command: string, verb: string, detail: string): MachineError {
  return new MachineError(
    "protocol_violation",
    `Provisioner '${command}' violated ${OMEGA_MACHINE_PROVISIONER_PROTOCOL} on verb '${verb}': ${detail}`,
    { detail }
  );
}

function buildEnv(
  explicit: Readonly<Record<string, string>> | undefined,
  passthrough: readonly string[] | undefined
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const key of passthrough ?? []) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(explicit ?? {})) {
    env[key] = value;
  }
  return env;
}

interface ProvisionerResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly spawnFailed: boolean;
}

interface RunProvisionerOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

/** Spawn the provisioner with an output cap and a process-GROUP kill on timeout or cancel. */
function runProvisioner(options: RunProvisionerOptions): Promise<ProvisionerResult> {
  return new Promise((resolve) => {
    const detached = process.platform !== "win32";
    const child = spawn(options.command, [...options.args], {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: options.env,
      detached,
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = ""; const stdoutDecoder = new StringDecoder("utf8");
    let stderr = ""; const stderrDecoder = new StringDecoder("utf8");
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const terminate = (): void => {
      // Kill the GROUP: a provisioner that shelled out to terraform/gcloud leaves grandchildren, and
      // killing only the direct child would leave the real work running and the cloud bill growing.
      try {
        if (detached && child.pid !== undefined) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // Already gone.
      }
      killTimer = setTimeout(() => {
        try {
          if (detached && child.pid !== undefined) {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Already gone.
        }
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      timedOut = true;
      terminate();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const settle = (result: ProvisionerResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= options.maxOutputBytes) {
        stdout += stdoutDecoder.write(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= options.maxOutputBytes) {
        stderr += stderrDecoder.write(chunk);
      }
    });

    child.on("error", (error: Error) => {
      settle({ stdout: stdout + stdoutDecoder.end(), stderr: `${stderr}${stderrDecoder.end()}${error.message}`, exitCode: -1, timedOut, spawnFailed: true });
    });
    child.on("close", (code: number | null) => {
      settle({ stdout: stdout + stdoutDecoder.end(), stderr: stderr + stderrDecoder.end(), exitCode: code ?? -1, timedOut, spawnFailed: false });
    });

    child.stdin.on("error", () => {
      // A provisioner that never reads stdin is legal; do not crash the parent on EPIPE.
    });
    child.stdin.end(options.stdin);
  });
}

function truncate(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 2_000 ? `${textStart(trimmed, 2_000)}...` : trimmed;
}

function requireNonEmpty(value: string, field: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) {
    throw new MachineError("invalid_options", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function positive(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new MachineError("invalid_options", `${field} must be a positive number.`);
  }
  return value;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { StringDecoder } from "node:string_decoder";
import { textStart } from "../../society-text-cut.js";
