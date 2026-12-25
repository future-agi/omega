// Host side of the bridge's Postgres backend. The bridge child runs customer code, so whatever its database URI reaches,
// raw SQL reaches: the host provisions a role and schema of the deployment's own over an ADMIN connection the child never
// sees, and hands the child only the path of a 0600 file holding that role's URI (OMEGA_BRIDGE_POSTGRES_URI_PATH). The admin URI file and
// the HMAC key file are the host's own inputs; neither path is ever put in the child's environment or argv.
import { execFile } from "node:child_process";
import { closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, mkdtempSync, openSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The inputs are PATHS (*_PATH, never *_FILE: a platform that expands every *_FILE variable would put the contents in an
// environment). Contents never enter any environment; see checkBridgeSecretPath. There is no alias for the old names.
export const BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE = "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH";
export const BRIDGE_POSTGRES_KEY_PATH_VARIABLE = "OMEGA_BRIDGE_POSTGRES_KEY_PATH";
const ADMIN_MAX_BYTES = 4096, KEY_MAX_BYTES = 1024;
const CONFIG_REFUSED = "bridge postgres configuration refused";
/** Optional interpreter for the host helper (default: the project's .venv, then python3). */
export const BRIDGE_POSTGRES_PYTHON_VARIABLE = "OMEGA_BRIDGE_POSTGRES_PYTHON";
// The child hand-off: a PATH to the child's own role's URI file (never a *_FILE name, never the URI). A platform that provisions
// host-side sets the same variable in the container; the host then passes that file as-is. The old POSTGRES_URI_FILE is not read.
export const BRIDGE_POSTGRES_CHILD_FILE_VARIABLE = "OMEGA_BRIDGE_POSTGRES_URI_PATH";
/** A platform config value (not a user flag): set to 1 where the platform provisions, so admin variables there are refused. */
export const BRIDGE_PLATFORM_PROVISIONED_VARIABLE = "OMEGA_BRIDGE_PLATFORM_PROVISIONED";
/** Host configuration (never a request): the uid and gid the bridge child runs as. Both are needed; unset: the host's own. */
export const BRIDGE_CHILD_UID_VARIABLE = "OMEGA_BRIDGE_CHILD_UID";
export const BRIDGE_CHILD_GID_VARIABLE = "OMEGA_BRIDGE_CHILD_GID";
/**
 * Host configuration only (not project env, a .env, omega.studio.json env or a request): "1" is the operator's statement that this host
 * serves one tenant. Only then may `checkpointer.serde` use pickle_fallback or modules outside the project; per-deployment child identities and
 * a platform-provisioned deployment stay restricted even with it set.
 */
export const BRIDGE_SERDE_SINGLE_TENANT_VARIABLE = "OMEGA_BRIDGE_SERDE_SINGLE_TENANT";

/**
 * Opens `file` with O_NOFOLLOW and O_NONBLOCK and checks the open descriptor: a regular file, mode exactly 0600, owned by the effective uid,
 * at most `maxBytes`. Any failure is the one fixed refusal, naming no path and no value. `euid` is a seam for tests; null skips the
 * owner check (a platform's child URI file is owned by the child's uid, not the host's).
 */
export function checkBridgeSecretPath(file: string, maxBytes: number, euid: number | null = process.geteuid?.() ?? -1): void {
  let descriptor: number | undefined;
  try {
    if (!path.isAbsolute(file)) throw new Error("refused");
    // O_NONBLOCK: opening a FIFO with no writer returns at once, and the file-type check below refuses it.
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || (euid !== null && info.uid !== euid) || info.size > maxBytes) throw new Error("refused");
  } catch { throw new Error(CONFIG_REFUSED); }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

/**
 * The proxy names a platform can set for its children. The host configuration carries them (the boot snapshot or the frozen serve
 * configuration, never a live environment a project could change); startBridgeProcess gives a child the ones it passes (not ALL_PROXY,
 * which the platform's HTTP CONNECT gateway does not serve) and drops every proxy name the project declared.
 */
export const BRIDGE_PROXY_VARIABLES: readonly string[] = Object.freeze(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy"] as const);

/** The host-configuration names the host-side steps read: the provisioning paths and ids (never given to a child) and the proxy names (given as startBridgeProcess says). */
const HOST_CONFIGURATION_NAMES: readonly string[] = [
  ...BRIDGE_PROXY_VARIABLES,
  BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_CHILD_GID_VARIABLE,
  BRIDGE_POSTGRES_CHILD_FILE_VARIABLE, BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_SERDE_SINGLE_TENANT_VARIABLE
];

/**
 * The host configuration out of the host's environment: exactly the names above that are set. A bridge whose own environment
 * is reduced (automatic discovery) still gets per-deployment provisioning from this, and it never carries a shared or admin URI.
 */
export function bridgeHostConfiguration(environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of HOST_CONFIGURATION_NAMES) { const value = named(environment, name); if (value !== undefined) picked[name] = value; }
  return picked;
}
/**
 * The environment the host-side steps of a bridge start read: the bridge's own environment, except that when the caller gives a host
 * configuration, the host configuration names come from it alone. A name the given configuration lacks stays absent, so the bridge's
 * environment (in a worker, the project's) can neither add nor change the child ids, the admin and key paths or the helper interpreter.
 */
export function bridgeHostEnvironment(environment: Readonly<Record<string, string | undefined>>, hostConfiguration?: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  if (hostConfiguration === undefined) return { ...environment };
  const own: Record<string, string | undefined> = {};
  for (const name of Object.keys(environment)) if (!HOST_CONFIGURATION_NAMES.includes(name)) own[name] = environment[name];
  return { ...own, ...hostConfiguration };
}
const HELPER_TIMEOUT_MS = 60_000;

/** The identity a bridge child runs as when the host runs it as another user. */
export interface BridgeChildOwner { readonly uid: number; readonly gid: number }

/** The child identity the host configured: both variables as whole non-negative numbers, else undefined (a half-set pair is a refusal). */
export function bridgeChildOwner(environment: BridgePostgresInput["environment"]): BridgeChildOwner | undefined {
  const uid = named(environment, BRIDGE_CHILD_UID_VARIABLE), gid = named(environment, BRIDGE_CHILD_GID_VARIABLE);
  if (uid === undefined && gid === undefined) return undefined;
  if (uid === undefined || gid === undefined || !/^\d{1,10}$/.test(uid) || !/^\d{1,10}$/.test(gid)) {
    throw new Error(`${BRIDGE_CHILD_UID_VARIABLE} and ${BRIDGE_CHILD_GID_VARIABLE} must both be set to whole numbers`);
  }
  if (Number(uid) > 2_147_483_647 || Number(gid) > 2_147_483_647) throw new Error(`${BRIDGE_CHILD_UID_VARIABLE} and ${BRIDGE_CHILD_GID_VARIABLE} must both be set to whole numbers`);
  return { uid: Number(uid), gid: Number(gid) };
}

/**
 * Hands the per-deployment URI directory (0700) and file (0600) to the child's identity, through DESCRIPTORS only: both are opened
 * without following symlinks and checked by fstat BEFORE any ownership moves (the directory: a directory, the host's own, no
 * group or other bits; the file: a regular file, the host's own, mode 0600, one link), then changed with fchown/fchmod on those
 * descriptors, the file first and the directory last, so the child cannot swap anything between the check and the change. Any
 * failure is the one fixed refusal. Attempted only when the child's identity differs from the host's; the admin and key files are
 * never touched here. `current` and `fchown` are seams for tests.
 */
export function handUriToChild(directory: string, file: string, owner: BridgeChildOwner | undefined,
  current: { readonly uid: number; readonly gid: number } = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 },
  fchown: (descriptor: number, uid: number, gid: number) => void = fchownSync): boolean {
  if (owner === undefined || (owner.uid === current.uid && owner.gid === current.gid)) return false;
  let directoryFd: number | undefined, fileFd: number | undefined;
  try {
    directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const folder = fstatSync(directoryFd);
    if (!folder.isDirectory() || folder.uid !== current.uid || (folder.mode & 0o077) !== 0) throw new Error("refused");
    fileFd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const entry = fstatSync(fileFd);
    if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== current.uid || (entry.mode & 0o777) !== 0o600) throw new Error("refused");
    fchown(fileFd, owner.uid, owner.gid);
    fchown(directoryFd, owner.uid, owner.gid);
    fchmodSync(directoryFd, 0o700);
    fchmodSync(fileFd, 0o600);
    return true;
  } catch { throw new Error(CONFIG_REFUSED); }
  finally {
    if (fileFd !== undefined) closeSync(fileFd);
    if (directoryFd !== undefined) closeSync(directoryFd);
  }
}

export interface BridgePostgresInput {
  /** The host's own environment (where the admin and key file paths are read from). */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The child's OMEGA_BRIDGE_DATA directory: its deployment id. */
  readonly dataDir: string;
  readonly cwd: string;
  /** The child's identity, when it differs from the host's: its URI directory and file are handed to it. */
  readonly childOwner?: BridgeChildOwner;
  /** Test seam: the helper script (default: the package's provision_cli.py). */
  readonly helperPath?: string;
}

export interface BridgePostgresChild {
  /** The 0600 file holding the deployment's own role URI: the only database input the child gets. */
  readonly file: string;
  readonly cleanup: () => void;
}

function named(environment: BridgePostgresInput["environment"], name: string): string | undefined {
  const value = Object.hasOwn(environment, name) ? environment[name] : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
}

export const HELPER_LACKS_PSYCOPG = "bridge postgres helper interpreter lacks psycopg";

/** The child identity when it differs from the host's (Layout H), else undefined. */
function layoutHOwner(input: BridgePostgresInput): BridgeChildOwner | undefined {
  const owner = input.childOwner ?? bridgeChildOwner(bridgeHostConfiguration(input.environment));
  return owner !== undefined && (owner.uid !== process.getuid?.() || owner.gid !== process.getgid?.()) ? owner : undefined;
}

function interpreter(input: BridgePostgresInput): string {
  const chosen = named(input.environment, BRIDGE_POSTGRES_PYTHON_VARIABLE);
  if (chosen !== undefined) return chosen;
  const venv = path.join(input.cwd, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return existsSync(venv) ? venv : "python3";
}

/** The deployment id both verbs use: the child's data directory with the symlinks of its existing part resolved (as before). */
function deploymentId(dataDir: string): string {
  const absolute = path.resolve(dataDir);
  let existing = absolute;
  const rest: string[] = [];
  while (!existsSync(existing) && path.dirname(existing) !== existing) { rest.unshift(path.basename(existing)); existing = path.dirname(existing); }
  try { return path.join(realpathSync(existing), ...rest); } catch { return absolute; }
}

/** A container that holds the admin variables AND the platform marker is a misconfigured platform: refused, whatever else is set. */
function refuseAdminInPlatformContainer(environment: BridgePostgresInput["environment"]): void {
  const admin = named(environment, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE) !== undefined || named(environment, BRIDGE_POSTGRES_KEY_PATH_VARIABLE) !== undefined;
  if (admin && named(environment, BRIDGE_PLATFORM_PROVISIONED_VARIABLE) === "1") throw new Error(CONFIG_REFUSED);
}

/** The one refusal under Layout H: the platform provisions (and erases) the deployment database before the start; serve never does. */
export const BRIDGE_LAYOUT_H_PROVISION_REFUSED = "bridge postgres provisioning refused under Layout H";
const LAYOUT_H_REFUSED_LINE = "Layout H refused the bridge postgres provisioning: the platform provisions the deployment database before the start\n";

function refuseUnderLayoutH(): never {
  try { process.stderr.write(LAYOUT_H_REFUSED_LINE); } catch { /* logging never decides */ }
  throw new Error(BRIDGE_LAYOUT_H_PROVISION_REFUSED);
}

/**
 * Layout H (a child identity other than the host's): the admin URI path or key path variable is refused with one fixed message that
 * names no path or value, before any file, connection or process. With the platform marker the child's own URI file must be set:
 * the marker grants nothing by itself. Off Layout H (no child owner) nothing here applies.
 */
function refuseProvisioningUnderLayoutH(input: BridgePostgresInput, verb: "provision" | "erase"): void {
  const admin = named(input.environment, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE) !== undefined || named(input.environment, BRIDGE_POSTGRES_KEY_PATH_VARIABLE) !== undefined;
  // The marker matters only for a provision without the child's URI file; otherwise (erase, or the file set) it decides nothing here.
  const markerWithoutFile = verb === "provision" && named(input.environment, BRIDGE_PLATFORM_PROVISIONED_VARIABLE) === "1"
    && named(input.environment, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE) === undefined;
  if (!admin && !markerWithoutFile) return;
  if (layoutHOwner(input) !== undefined) refuseUnderLayoutH();
}

function runHelper(input: BridgePostgresInput, action: "provision" | "erase", extra: readonly string[]): Promise<void> {
  const admin = named(input.environment, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE), key = named(input.environment, BRIDGE_POSTGRES_KEY_PATH_VARIABLE);
  if (admin === undefined) return Promise.resolve();
  if (key === undefined) return Promise.reject(new Error(CONFIG_REFUSED));
  // Under per-deployment child identities serve never provisions (refuseProvisioningUnderLayoutH): the Python helper is for hosts without them.
  try { if (layoutHOwner(input) !== undefined) refuseUnderLayoutH(); } catch (error) { return Promise.reject(error); }
  try { checkBridgeSecretPath(admin, ADMIN_MAX_BYTES); checkBridgeSecretPath(key, KEY_MAX_BYTES); } catch (error) { return Promise.reject(error); }
  let program: string;
  const helper = input.helperPath ?? fileURLToPath(new URL("./omega_bridge/provision_cli.py", import.meta.url));
  const deployment = deploymentId(input.dataDir);
  const env: Record<string, string> = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key };
  // The helper reads the two PATHS from its environment (never argv values); contents are in no environment.
  for (const name of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) { const value = named(input.environment, name); if (value !== undefined) env[name] = value; }
  try { program = interpreter(input); } catch (error) { return Promise.reject(error); }
  const args = ["-I", "-B", helper, action, "--deployment", deployment, ...extra];
  return new Promise((resolve, reject) => {
    execFile(program, args, { env, timeout: HELPER_TIMEOUT_MS, maxBuffer: 4096, shell: false }, (error, stdout) => {
      // The helper prints exactly one JSON object with fixed tokens; nothing it prints can carry a URI, host or path.
      let answer: unknown;
      try { answer = JSON.parse(stdout.trim()); } catch { answer = undefined; }
      const absent = answer === undefined ? incompleteInstallation(helper) : undefined;
      if (absent !== undefined) { reject(absent); return; }
      const fields = typeof answer === "object" && answer !== null ? answer as Record<string, unknown> : {};
      if (error === null && fields.ok === true) { resolve(); return; }
      const code = typeof fields.code === "string" && /^[a-z_0-9]{1,64}$/.test(fields.code) ? fields.code : "persistence_provision_failed";
      // The interpreter that ran the helper cannot import psycopg: one fixed message, with no path, version or traceback.
      if (code === "interpreter_lacks_psycopg") { reject(new Error(HELPER_LACKS_PSYCOPG)); return; }
      reject(new Error(`bridge postgres ${action} failed: ${code}`));
    });
  });
}

/**
 * Provisions the deployment's own role and schema and writes its 0600 URI file in a fresh 0700 directory. Without an admin
 * path in the host environment it does nothing, except in PLATFORM mode: a platform that provisions host-side hands the
 * container only the child's own URI path (OMEGA_BRIDGE_POSTGRES_URI_PATH), which is passed as-is (checked, never provisioned,
 * never removed). Otherwise the single-URI and SQLite behaviour is unchanged.
 */
export async function provisionBridgePostgres(input: BridgePostgresInput): Promise<BridgePostgresChild | undefined> {
  refuseAdminInPlatformContainer(input.environment);
  refuseProvisioningUnderLayoutH(input, "provision");
  if (named(input.environment, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE) === undefined) {
    const platformFile = named(input.environment, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE);
    if (platformFile === undefined) return undefined;
    checkBridgeSecretPath(platformFile, ADMIN_MAX_BYTES, null);
    return { file: platformFile, cleanup: () => undefined };
  }
  const directory = mkdtempSync(path.join(tmpdir(), "omega-bridge-pg-"));
  const file = path.join(directory, "uri");
  const cleanup = (): void => { rmSync(directory, { recursive: true, force: true }); };
  try {
    await runHelper(input, "provision", ["--uri-out", file]);
    if ((statSync(file).mode & 0o777) !== 0o600) throw new Error("bridge postgres URI file is not 0600");
    handUriToChild(directory, file, input.childOwner);
  } catch (error) { cleanup(); throw error; }
  return { file, cleanup };
}

/** Host erase, authoritative: drops the deployment's sessions, schema, grants and role over the admin connection. */
export async function eraseBridgePostgres(input: BridgePostgresInput): Promise<boolean> {
  refuseAdminInPlatformContainer(input.environment);
  refuseProvisioningUnderLayoutH(input, "erase");
  if (named(input.environment, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE) === undefined) return false;
  await runHelper(input, "erase", []);
  return true;
}

/** Why a program could not start from `file`, one this package ships: the installation lacks it. Undefined when it is there. */
export function incompleteInstallation(file: string): Error | undefined {
  return existsSync(file) ? undefined : new Error(`This installation of Omega lacks ${path.basename(file)}; install Omega again`);
}
