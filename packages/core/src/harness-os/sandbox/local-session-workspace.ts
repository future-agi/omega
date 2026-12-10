import { constants } from "node:fs";
import { readLocalMachineId } from "./local-machine-id.js";
import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { MACHINE_SESSION_WORKSPACE_SCRIPT } from "../machine/session-workspace-script.js";
import { buildScrubbedEnv, spawnCapped } from "./exec.js";
import { SessionWorkspaceError, type SessionWorkspaceMachineIdentity } from "./session-workspace.js";
import type { SandboxWorkspace } from "./types.js";

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

/** OS machine + boot proof, without exposing the underlying host UUID. A reboot is a new live instance. */
export async function inspectLocalSessionMachine(baseDir: string, options: { readonly initialize?: boolean } = {}): Promise<SessionWorkspaceMachineIdentity> {
  let host: string;
  let boot: string;
  if (process.platform === "linux") {
    host = await readLocalMachineId(baseDir, options);
    boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  } else if (process.platform === "darwin") {
    const query = async (key: string): Promise<string> => {
      const result = await spawnCapped({ command: "/usr/sbin/sysctl", args: ["-n", key], cwd: process.cwd(), env: buildScrubbedEnv({}, []), timeoutMs: 5_000, maxOutputBytes: 1024 });
      if (result.exitCode !== 0 || result.truncated) throw new SessionWorkspaceError("workspace_unavailable", "Local host instance could not be inspected.");
      return result.stdout.trim();
    };
    const registry = await spawnCapped({ command: "/usr/sbin/ioreg", args: ["-rd1", "-c", "IOPlatformExpertDevice"], cwd: process.cwd(), env: buildScrubbedEnv({}, []), timeoutMs: 5_000, maxOutputBytes: 65_536 });
    host = registry.exitCode === 0 && !registry.truncated ? /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(registry.stdout)?.[1] ?? "" : "";
    boot = await query("kern.boottime");
  } else {
    throw new SessionWorkspaceError("workspace_unavailable", "Persistent local sessions require a supported POSIX host.");
  }
  if (!host || !boot) throw new SessionWorkspaceError("workspace_unavailable", "Local host identity is absent.");
  const metadata = path.join(baseDir, ".omega-session-ownership");
  if (options.initialize !== false) await mkdir(metadata, { mode: 0o700, recursive: true });
  if (await realpath(metadata) !== metadata) throw new SessionWorkspaceError("workspace_unavailable", "Local session ownership directory is not canonical.");
  const keyPath = path.join(metadata, "host-key");
  let file;
  try {
    // A read must inspect the current key, not create and fsync a losing candidate every time.
    // Do not cache its bytes: replacement/deletion must change the identity and revoke old handles.
    file = await open(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (options.initialize === false) throw new SessionWorkspaceError("workspace_unavailable", "Local ownership key is absent; cleanup lookup cannot initialize authority.");
    const temporary = `${keyPath}.${randomBytes(16).toString("hex")}.tmp`;
    try {
      const candidate = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await candidate.writeFile(randomBytes(32).toString("hex")); await candidate.sync(); } finally { await candidate.close(); }
      // The hard link elects one complete durable key across concurrently starting processes.
      await link(temporary, keyPath);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { await unlink(temporary).catch(() => undefined); }
    file = await open(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  }
  let key: string;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== 64) throw new SessionWorkspaceError("workspace_unavailable", "Local ownership key is invalid.");
    key = await file.readFile("utf8");
  } finally { await file.close(); }
  if (!/^[0-9a-f]{64}$/u.test(key)) throw new SessionWorkspaceError("workspace_unavailable", "Local ownership key is invalid.");
  return { providerKind: "local", machineId: `local-${hash(host)}`, instanceId: hash(`${host}\n${boot}`), ownershipNonce: hash(`${key}\n${host}\n${boot}`) };
}

/** All proof data is stdin; the Python helper opens path components relative to no-follow directory FDs. */
export async function localSessionRequest<T = Record<string, never>>(input: {
  workspace: SandboxWorkspace; action: string; approvedBaseDir: string; extra?: Record<string, unknown>;
  initializeMachine?: boolean;
}): Promise<{ value: T; machine: SessionWorkspaceMachineIdentity }> {
  const machine = await inspectLocalSessionMachine(input.approvedBaseDir, input.initializeMachine === undefined ? {} : { initialize: input.initializeMachine });
  const result = await spawnCapped({ command: "python3", args: ["-I", "-S", "-c", MACHINE_SESSION_WORKSPACE_SCRIPT], cwd: process.cwd(), env: buildScrubbedEnv({}, []),
    stdin: JSON.stringify({ ...input.extra, workspace: input.workspace, action: input.action, machine, approvedBaseDir: input.approvedBaseDir }), timeoutMs: 15_000, maxOutputBytes: 12 * 1024 * 1024 });
  let response: { ok?: boolean; value?: T; code?: string; message?: string } = {};
  try { response = JSON.parse(result.stdout) as typeof response; } catch { /* Fail closed below. */ }
  if (result.exitCode === 0 && !result.truncated && response.ok === true) return { value: response.value as T, machine };
  const codes = ["workspace_conflict", "workspace_not_found", "workspace_path_refused", "workspace_too_large", "workspace_unavailable", "workspace_busy"] as const;
  const code = codes.find((candidate) => candidate === response.code) ?? "workspace_unavailable";
  throw new SessionWorkspaceError(code, response.ok === false && typeof response.message === "string" ? response.message : "Local workspace operation could not be verified.");
}
