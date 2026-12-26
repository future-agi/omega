// Starting one agent process: one concern, kept small and explicit for review (a child process Studio starts).
//   - No shell: the command is an argument list, run as given (its first item is the program).
//   - Its working directory is inside the project directory (symlinks resolved), or it is refused.
//   - Its environment is built by name, never copied whole: PATH, HOME, LANG, LC_ALL, LC_CTYPE, TZ and TMPDIR when
//     they are set, each variable the project lists in `bridge.env` (no OMEGA_* or FI_* name), and the four
//     OMEGA_BRIDGE_* variables. No Omega or Future AGI credential reaches it.
//   - It listens on 127.0.0.1 only, on a port picked here, and is shown a token minted here at each start.
//   - Its stdin stays open, so a process that reads it sees end-of-file when the worker that started it is gone; it is
//     also stopped (SIGTERM, then SIGKILL) when the worker stops it or exits.
// Its own output goes to this process's stderr unchanged, and its last line is kept for messages, bounded to one line.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { BridgeConnection } from "./client.js";
import { BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE, BRIDGE_PROXY_VARIABLES, BRIDGE_SERDE_SINGLE_TENANT_VARIABLE, bridgeChildOwner, bridgeHostEnvironment, provisionBridgePostgres, type BridgeChildOwner } from "./postgres-host.js";
import { startBridgeTraceRelay, type BridgeTraceStats } from "./traces.js";
import {
  BRIDGE_DATA_VARIABLE, BRIDGE_DEBUG_PORT_VARIABLE, BRIDGE_DEBUG_WAIT_VARIABLE, BRIDGE_PORT_VARIABLE, BRIDGE_PROTOCOL, BRIDGE_PROTOCOL_VARIABLE, BRIDGE_SERDE_RESTRICTED_VARIABLE, BRIDGE_TOKEN_VARIABLE, isVariableName, lastBoundedLine
} from "./protocol.js";

/** Variables passed through when they are set, so a process finds its interpreter, home, locale and temp directory. */
export const BRIDGE_PASSED_VARIABLES: readonly string[] = Object.freeze(["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"] as const);
export { BRIDGE_PROXY_VARIABLES };
/** The longest platform proxy value a child is given, in bytes. */
export const BRIDGE_PROXY_VALUE_MAX_BYTES = 4_096;
const PROXY_NOT_VALID = "bridge child start refused: a platform proxy setting is not valid";
const PROXY_HAS_CREDENTIALS = "bridge child start refused: a platform proxy setting carries credentials";
const PROXY_CASE_FORMS_DISAGREE = "bridge child start refused: the platform's proxy settings disagree between their case forms";
const PROXY_REPLACED_NOTE = "omega-bridge: project proxy settings were replaced by the platform's";
/** Proxy names in every case form: the project's declarations of these are dropped when the platform sets a proxy. */
const isProxyName = (name: string): boolean => BRIDGE_PROXY_VARIABLES.includes(name.toLowerCase());
/** A URL-valued proxy name (it can carry userinfo); NO_PROXY and ALL_PROXY are not passed as URLs. */
const isProxyUrlName = (name: string): boolean => name.toLowerCase() === "https_proxy" || name.toLowerCase() === "http_proxy";
/**
 * Userinfo: any `@` (or a `%40` that decodes to one) in the authority. A scheme counts only when its `://` comes before the first of `/`, `?`, `#` or
 * `@`; the authority then runs to the first `/`, `?` or `#`. The scan reads UTF-16 code units throughout, so no index mixes units and code points.
 */
function hasUserinfo(value: string): boolean {
  let start = 0;
  for (let at = 0; at < value.length; at += 1) {
    const unit = value[at];
    if (unit === "/" || unit === "?" || unit === "#" || unit === "@") break;
    if (unit === ":" && value.startsWith("//", at + 1)) { start = at + 3; break; }
  }
  let end = value.length;
  for (let at = start; at < value.length; at += 1) {
    const unit = value[at];
    if (unit === "/" || unit === "?" || unit === "#") { end = at; break; }
  }
  const authority = value.slice(start, end);
  if (authority.includes("@") || authority.toLowerCase().includes("%40")) return true;
  // WHATWG parsing also reads `http:/u:p@h`, `http:///u:p@h` and `http:\\/u:p@h` as having userinfo.
  try {
    const url = new URL(value);
    return url.username !== "" || url.password !== "";
  } catch { return false; }
}

/**
 * The password inside a proxy value's userinfo, as written and percent-decoded, for a value with or without a scheme (`user:pw@proxy:3128`).
 * Uses the same authority scan as hasUserinfo, so a value it refuses on the hosted profile is one whose password it hides everywhere else.
 */
export function bridgeProxyUserinfoSecrets(value: string): string[] {
  const secrets: string[] = [];
  const add = (password: string): void => {
    if (password === "") return;
    secrets.push(password);
    try { const decoded = decodeURIComponent(password); if (decoded !== password) secrets.push(decoded); } catch { /* Not valid percent-encoding: the raw form is kept. */ }
  };
  try {
    const url = new URL(value);
    if (url.password !== "") { add(url.password); return secrets; }
  } catch { /* A value with no scheme is read below. */ }
  let start = 0;
  for (let at = 0; at < value.length; at += 1) {
    const unit = value[at];
    if (unit === "/" || unit === "?" || unit === "#" || unit === "@") break;
    if (unit === ":" && value.startsWith("//", at + 1)) { start = at + 3; break; }
  }
  let end = value.length;
  for (let at = start; at < value.length; at += 1) {
    const unit = value[at];
    if (unit === "/" || unit === "?" || unit === "#") { end = at; break; }
  }
  const authority = value.slice(start, end), last = authority.lastIndexOf("@");
  if (last < 0) return secrets;
  const info = authority.slice(0, last), colon = info.indexOf(":");
  if (colon >= 0) add(info.slice(colon + 1));
  return secrets;
}
const hasControlCharacter = (value: string): boolean => value.includes("\0") || value.includes("\r") || value.includes("\n");

/**
 * The proxy settings a platform gives its children, from the host configuration alone: the names it sets (an empty value is not set).
 * `replace` is true when it sets any name, ALL_PROXY included, so the project's proxy names are dropped; `pass` holds the ones the child is
 * given. A value over the byte limit or holding NUL or a line break refuses the start, and on the hosted profile (the platform marker is 1)
 * so does one with userinfo. The refusals are fixed messages that echo no part of a value.
 */
export function bridgePlatformProxy(hostConfiguration: Readonly<Record<string, string | undefined>> | undefined): { readonly replace: boolean; readonly pass: Readonly<Record<string, string>> } {
  const pass: Record<string, string> = {};
  if (hostConfiguration === undefined) return { replace: false, pass };
  const set = BRIDGE_PROXY_VARIABLES.filter((name) => Object.hasOwn(hostConfiguration, name) && typeof hostConfiguration[name] === "string" && hostConfiguration[name] !== "");
  const hosted = Object.hasOwn(hostConfiguration, BRIDGE_PLATFORM_PROVISIONED_VARIABLE) && hostConfiguration[BRIDGE_PLATFORM_PROVISIONED_VARIABLE] === "1";
  // Two case forms of one name that both carry a value and differ would let a tool read whichever form it prefers: refuse, saying nothing of either.
  for (const name of set) {
    if (name.toLowerCase() === "all_proxy") continue; // never passed, so its case forms cannot disagree in the child
    const other = name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase();
    if (set.includes(other) && hostConfiguration[other] !== hostConfiguration[name]) throw new Error(PROXY_CASE_FORMS_DISAGREE);
  }
  for (const name of set) {
    if (name.toLowerCase() === "all_proxy") continue;
    const value = hostConfiguration[name]!;
    if (Buffer.byteLength(value, "utf8") > BRIDGE_PROXY_VALUE_MAX_BYTES || hasControlCharacter(value)) throw new Error(PROXY_NOT_VALID);
    if (hosted && isProxyUrlName(name) && hasUserinfo(value)) throw new Error(PROXY_HAS_CREDENTIALS);
    pass[name] = value;
  }
  return { replace: set.length > 0, pass };
}

/** Name prefixes a project may not pass by name: Omega's own variables and Future AGI's. */
export const BRIDGE_REFUSED_PREFIXES: readonly string[] = Object.freeze(["OMEGA_", "FI_"] as const);
export const BRIDGE_MAX_ARGUMENTS = 64;
export const BRIDGE_MAX_VARIABLES = 100;
const STOP_GRACE_MS = 3_000;
const OUTPUT_TAIL = 4_096;
const ownedBridgeGroups = new Set<(signal: NodeJS.Signals) => void>();
// Every live child this process started, so a deployment data erase can stop them all before the host erase, and refuse starts meanwhile.
const liveBridgeProcesses = new Set<{ stop(): void; readonly exited: Promise<BridgeExit> }>();
// A count, not a flag: two erases overlap, and the first to finish must not lift the other's refusal.
let startRefusals = 0;
const STARTS_REFUSED = "bridge starts are refused while the deployment data is erased";

/** Stops every live bridge child started here and waits for each to exit; with `refuseStarts` no child starts until allowBridgeStarts(). Returns how many were stopped. */
export async function stopAllBridgeProcesses(options: { readonly refuseStarts?: boolean } = {}): Promise<number> {
  if (options.refuseStarts === true) startRefusals += 1;
  const live = [...liveBridgeProcesses];
  for (const bridge of live) bridge.stop();
  await Promise.all(live.map((bridge) => bridge.exited));
  return live.length;
}

/** Lifts ONE refusal that stopAllBridgeProcesses({ refuseStarts: true }) set; starts resume when every refusal is lifted. */
export function allowBridgeStarts(): void { startRefusals = Math.max(0, startRefusals - 1); }
let finishTermination: (() => void) | undefined;
let signalled = false;

/** Whether a signal to stop has reached this process while it owned an agent's process, which it stops then. */
export function stoppedBySignal(): boolean { return signalled; }

function onOwnerSignal(signal: NodeJS.Signals): void {
  signalled = true;
  if (finishTermination !== undefined) { finishTermination(); return; }
  const signalOwned = (next: NodeJS.Signals): void => {
    for (const signalTree of ownedBridgeGroups) {
      try { signalTree(next); } catch { /* A failed group must not prevent the others or owner from terminating. */ }
    }
  };
  // Keep the deadline referenced until all owned groups settle.
  const deadline = setTimeout(() => finishTermination?.(), STOP_GRACE_MS);
  finishTermination = () => {
    clearTimeout(deadline);
    signalOwned("SIGKILL");
    const handled = process.listenerCount(signal) > 1;
    finishTermination = undefined;
    if (!handled || ownedBridgeGroups.size === 0) {
      process.removeListener("SIGINT", onOwnerSignal);
      process.removeListener("SIGTERM", onOwnerSignal);
    }
    if (!handled) process.kill(process.pid, signal);
  };
  signalOwned("SIGTERM");
}

function ownBridgeGroup(signalTree: (signal: NodeJS.Signals) => void): () => void {
  if (process.platform === "win32") return () => undefined;
  ownedBridgeGroups.add(signalTree);
  if (ownedBridgeGroups.size === 1 && finishTermination === undefined) {
    process.on("SIGINT", onOwnerSignal);
    process.on("SIGTERM", onOwnerSignal);
  }
  return () => {
    ownedBridgeGroups.delete(signalTree);
    if (ownedBridgeGroups.size === 0) {
      if (finishTermination !== undefined) { finishTermination(); return; }
      process.removeListener("SIGINT", onOwnerSignal);
      process.removeListener("SIGTERM", onOwnerSignal);
    }
  };
}

/** The command `bridge.command` names, resolved against the project. */
export interface BridgeCommand {
  /** The program, then its arguments. */
  readonly argv: readonly string[];
  /** Absolute; inside the project directory. */
  readonly cwd: string;
  /** Variable names whose values the process is given. */
  readonly env: readonly string[];
}

export interface BridgeExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface BridgeProcess {
  readonly connection: BridgeConnection;
  /** Settles when the process exits. */
  readonly exited: Promise<BridgeExit>;
  /** Its exit, once it has exited. */
  exit(): BridgeExit | undefined;
  /** The last non-empty line it wrote (stdout or stderr), bounded to one line with the values it was given hidden. */
  lastLine(): string;
  /** The values it was given by name and its token: hidden from any line of its output that is shown. */
  hidden(): readonly string[];
  traceStats?(): BridgeTraceStats;
  stop(): void;
}

export class BridgeCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeCommandError";
  }
}

/** Why `command` cannot be started for the project at `root`, or undefined when it can. */
export function bridgeCommandProblem(command: BridgeCommand, root: string): string | undefined {
  if (command.argv.length === 0 || command.argv.length > BRIDGE_MAX_ARGUMENTS) return `bridge.command needs 1 to ${String(BRIDGE_MAX_ARGUMENTS)} items`;
  if (command.argv.some((item) => item === "" || item.includes("\u0000"))) return "bridge.command items must be non-empty text without NUL";
  const inside = insideProject(root, command.cwd);
  if (inside !== true) return inside;
  if (command.env.length > BRIDGE_MAX_VARIABLES) return `bridge.env lists more than ${String(BRIDGE_MAX_VARIABLES)} names`;
  for (const name of command.env) {
    const problem = bridgeVariableProblem(name);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/** Why `name` cannot be passed to a process by `bridge.env`, or undefined when it can. */
export function bridgeVariableProblem(name: string): string | undefined {
  if (!isVariableName(name)) return `bridge.env ${JSON.stringify(name)} is not a variable name`;
  const upper = name.toUpperCase();
  if (BRIDGE_REFUSED_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return `bridge.env names ${name}; OMEGA_* and FI_* variables are never given to an agent process`;
  }
  return undefined;
}

function insideProject(root: string, cwd: string): true | string {
  let realRoot: string;
  let realCwd: string;
  try { realRoot = realpathSync(root); realCwd = realpathSync(cwd); }
  catch { return `bridge.cwd ${cwd} does not exist`; }
  const relative = path.relative(realRoot, realCwd);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return `bridge.cwd ${cwd} is outside the project`;
  return true;
}

/**
 * The process's whole environment, built by name: the passed variables that are set, the named ones that are set,
 * and the four OMEGA_BRIDGE_* variables. A null-prototype object, so nothing inherited is ever copied in.
 */
export function bridgeEnvironment(
  command: BridgeCommand, from: Readonly<Record<string, string | undefined>>, connection: BridgeConnection, dataDir: string,
  debug?: BridgeDebug, serdeRestricted = true
): Record<string, string> {
  const env = Object.create(null) as Record<string, string>;
  for (const name of [...BRIDGE_PASSED_VARIABLES, ...command.env]) {
    const value = Object.hasOwn(from, name) ? from[name] : undefined;
    if (typeof value === "string") env[name] = value;
  }
  env[BRIDGE_PORT_VARIABLE] = String(connection.port);
  env[BRIDGE_TOKEN_VARIABLE] = connection.token;
  env[BRIDGE_DATA_VARIABLE] = dataDir;
  env[BRIDGE_PROTOCOL_VARIABLE] = BRIDGE_PROTOCOL;
  // Always exactly "0" or "1", set last so no project value reaches the child: the child refuses to start on anything else.
  env[BRIDGE_SERDE_RESTRICTED_VARIABLE] = serdeRestricted ? "1" : "0";
  if (debug !== undefined) {
    env[BRIDGE_DEBUG_PORT_VARIABLE] = String(debug.port);
    if (debug.wait) env[BRIDGE_DEBUG_WAIT_VARIABLE] = "1";
  }
  return env;
}

/** `omega dev --debug-port`: the Python bridge child starts debugpy on 127.0.0.1:<port> (and, with wait, until a client attaches). */
export interface BridgeDebug {
  readonly port: number;
  readonly wait: boolean;
}

/** A free port on 127.0.0.1 (taken by the process right after; a race only fails that start). */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const picked = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => { if (picked > 0) resolve(picked); else reject(new Error("no loopback port was free")); });
    });
  });
}

/** Starts the process. Refuses (BridgeCommandError) a command bridgeCommandProblem refuses; never runs a shell. */
/**
 * Create the process data directory owner-only. A pre-existing directory keeps its mode under mkdir, so the process dir
 * and the bridge data root above it (never any other parent) are tightened to 0700 explicitly.
 */
export function ensureOwnerOnlyDataDirs(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  if (path.basename(path.dirname(dataDir)) === "bridge") chmodSync(path.dirname(dataDir), 0o700);
}

const DATA_DIR_REFUSED = "bridge data directory refused";
export interface ChildDataDirStat { readonly uid: number; readonly gid: number; readonly mode: number; isSymbolicLink(): boolean; isDirectory(): boolean }
export interface GroupEntry { readonly members: readonly string[] }
export interface PasswdEntry { readonly name: string; readonly uid: number; readonly gid: number }
/** What the getent reader calls: the absolute program, its arguments and the bounds. */
export type GetentExec = (file: string, args: readonly string[], options: Record<string, unknown>) => string;
/** Seams for prepareChildDataDirs; every default is the real call. */
export interface ChildDataDirIo {
  readonly current: { readonly uid: number; readonly gid: number };
  readonly lstat: (target: string) => ChildDataDirStat;
  readonly fstat: (descriptor: number) => ChildDataDirStat;
  readonly fchown: (descriptor: number, uid: number, gid: number) => void;
  readonly fchmod: (descriptor: number, mode: number) => void;
  /** One line per repaired directory, and one naming what a refusal stopped at; never reaches a client. */
  readonly log: (line: string) => void;
  /** The program the databases are read with (default: execFileSync). */
  readonly exec: GetentExec;
  /** The host's own gid and supplementary gids. */
  readonly hostGroups: () => readonly number[];
  /** The group's entry, or undefined when there is none (default: getent through `exec`). */
  readonly group?: (gid: number) => GroupEntry | undefined;
  /** Every passwd entry this host can see (default: getent through `exec`). */
  readonly passwd?: () => readonly PasswdEntry[];
}

const GETENT = "/usr/bin/getent";
const GETENT_OPTIONS = { shell: false, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL", maxBuffer: 16 << 20 } as const;
// Node has no getgrgid or getpwent: the databases are read with getent (absolute path, no shell, bounded). Exit 2 on `group` means no entry.
/** An error's own field (an exit status, an errno code), read without asking the prototype chain. */
function ownErrorField(error: unknown, name: "status" | "code"): unknown {
  return typeof error === "object" && error !== null && Object.hasOwn(error, name) ? (error as Record<string, unknown>)[name] : undefined;
}
function getent(exec: GetentExec, database: "group" | "passwd", key?: number): string {
  try { return exec(GETENT, key === undefined ? [database] : [database, String(key)], { ...GETENT_OPTIONS }); }
  catch (error) { if (database === "group" && ownErrorField(error, "status") === 2) return ""; throw error; }
}
function isDigits(text: string | undefined): text is string {
  if (text === undefined || text === "" || text.length > 10) return false;
  for (let index = 0; index < text.length; index++) { const code = text.charCodeAt(index); if (code < 48 || code > 57) return false; }
  return true;
}
/** The entry for `gid` in getent's group text. A line that does not parse is an error (the check fails closed). */
export function parseGroupEntry(text: string, gid: number): GroupEntry | undefined {
  let found: GroupEntry | undefined;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const fields = line.split(":");
    if (fields.length < 4 || !isDigits(fields[2])) throw new Error("malformed group line");
    if (fields[2] === String(gid)) found = { members: fields[3]!.split(",").filter((name) => name !== "") };
  }
  return found;
}
/** Every entry of getent's passwd text. A line that does not parse is an error (the check fails closed). */
export function parsePasswdEntries(text: string): PasswdEntry[] {
  const entries: PasswdEntry[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const fields = line.split(":");
    if (fields.length < 4 || fields[0] === "" || !isDigits(fields[2]) || !isDigits(fields[3])) throw new Error("malformed passwd line");
    entries.push({ name: fields[0]!, uid: Number(fields[2]), gid: Number(fields[3]) });
  }
  return entries;
}
const defaultChildDataDirIo: ChildDataDirIo = {
  current: { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 },
  lstat: (target) => lstatSync(target),
  fstat: (descriptor) => fstatSync(descriptor),
  fchown: fchownSync,
  fchmod: fchmodSync,
  log: (line) => { process.stderr.write(`${line}\n`); },
  exec: (file, args, options) => execFileSync(file, [...args], options) as unknown as string,
  hostGroups: () => [process.getgid?.() ?? -1, ...(process.getgroups?.() ?? [])]
};
const safeId = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const modeText = (mode: number): string => (mode & 0o7777).toString(8).padStart(4, "0");

/**
 * HAND-OFF PRIVILEGES: a hand-off child (its uid differs from the host's) runs with no-new-privs, empty permitted, effective, inheritable and
 * ambient sets, only the child's ids and groups, and the host's own (narrowed) bounding set, which no_new_privs makes unusable. Linux only
 * (/proc), and /usr/bin/setpriv (util-linux) is required. The host starts the child through setpriv, which Node's spawn {uid, gid} runs AS the
 * child (libuv drops groups and ids in the fork, before the only exec), so the child's environment is read only by the child, and the host needs
 * no CAP_SETPCAP.
 * OPERATORS: launch the host under no_new_privs (Node cannot set it on itself) with a bounding set that keeps CAP_SETUID, CAP_SETGID, CAP_CHOWN,
 * CAP_FOWNER and CAP_KILL. At every hand-off start, before it creates anything, the host reads its own /proc/self/status and refuses the start
 * unless NoNewPrivs is 1, its CapBnd is readable and setpriv is executable. Right after the child starts, its /proc/<pid>/status must show
 * NoNewPrivs 1, CapEff, CapPrm, CapInh and CapAmb 0, a CapBnd within the host's, all four Uid and Gid fields the child's, and no group but the
 * child's; otherwise (or when the child exits during the check) the child's group is killed and the start refused, with the reason and setpriv's
 * last stderr line logged. A group kill that fails for a reason other than ESRCH refuses every further start. There is no fallback to a
 * privileged spawn.
 *
 * Prepares the data directory of a child that will run as `owner` (a different uid), as the HOST and before the uid drop, so the child's
 * own mkdir does not meet a host-owned 0700 parent it cannot search. Every missing ancestor and a parent named `bridge` become host-owned,
 * group = the child's, 0710; the data directory itself becomes the child's, 0700. The existing directories from the data root's parent
 * (`<root>/.omega` or `/data`) down to `bridge/` are repaired the same way, which also mends a tree the earlier code left host-owned 0700.
 * A directory is repaired only when the host owns it with mode exactly 0700 and nothing in it is readable, writable or searchable by others
 * or owned by the child's group; the owner never changes. All checks for all components run before any change. Everything is checked and
 * changed through descriptors opened without following symlinks. Every failure is the one fixed error, with no path in it (the log names
 * the path or entry). The group is checked first: the 0710 parent gives the child's gid search, so that gid must belong to this
 * deployment alone (not 0, not the host's, no other member or primary user; a gid with no group entry passes only as the child's own primary group).
 * This sees only what this host can see. A host that is not root needs CAP_CHOWN to repair a directory and refuses without it, and a second child gid
 * on the same data root refuses: the data root's directories carry one deployment group.
 * The every-start exposure check covers the dirs whose access this code grants or relies on: the data root's parent (.omega or /data)
 * down to bridge/. Ancestors above that stay under the earlier rules (root- or host-owned, not child-writable, searchable); their o+
 * entries are the system's or host's own and not widened by us.
 */
export function prepareChildDataDirs(dataDir: string, owner: BridgeChildOwner, io: Partial<ChildDataDirIo> = {}): void {
  const use: ChildDataDirIo = { ...defaultChildDataDirIo, ...io };
  const opened: number[] = [];
  let logged = false;
  const refuseAt = (reason: string, where: string): never => { logged = true; try { use.log(`omega-bridge: bridge data directory refused: ${reason}: ${where}`); } catch { /* logging never decides */ } throw new Error("refused"); };
  const hostOwnedDirectory = (target: string): number => {
    const descriptor = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    opened.push(descriptor);
    const info = use.fstat(descriptor);
    if (!info.isDirectory() || info.uid !== use.current.uid) refuseAt("a directory this start made is not the host's", target);
    use.fchown(descriptor, use.current.uid, owner.gid); use.fchmod(descriptor, 0o710);
    return descriptor;
  };
  try {
    // 0. The identities are plain non-negative integers; the child is neither root nor the host's uid; the group belongs to this deployment alone.
    if (![owner.uid, owner.gid, use.current.uid].every(safeId)) refuseAt("not a plain non-negative integer", "child identity");
    if (owner.uid === 0 || owner.uid === use.current.uid) refuseAt("uid is root or the host's", "child identity");
    if (owner.gid === 0 || owner.gid === use.current.gid || use.hostGroups().includes(owner.gid)) refuseAt("gid is root's or one of the host's groups", "child identity");
    const passwd = (use.passwd ?? (() => parsePasswdEntries(getent(use.exec, "passwd"))))();
    const child = passwd.find((entry) => entry.uid === owner.uid);
    if (child === undefined) refuseAt("no passwd entry for the uid", "child identity");
    const childEntry = child!;
    const entry = (use.group ?? ((gid: number) => parseGroupEntry(getent(use.exec, "group", gid), gid)))(owner.gid);
    // No group entry (getent exit 2) passes only for the child's own primary group, a private group that has no entry.
    if (entry === undefined && childEntry.gid !== owner.gid) refuseAt("the gid has no group entry and is not the child's primary group", "child identity");
    if (entry !== undefined && entry.members.some((name) => name !== childEntry.name)) refuseAt("the group has another member", "child identity");
    if (passwd.some((other) => other.uid !== owner.uid && other.gid === owner.gid)) refuseAt("another user has this group as its primary group", "child identity");
    // 1. Every existing component, from "/", is a real directory (a symlink refuses); the first missing one starts the rest.
    const target = path.resolve(dataDir);
    const parts = target.split(path.sep).filter((part) => part !== "");
    const chain = parts.map((_, index) => path.sep + parts.slice(0, index + 1).join(path.sep));
    const existing: string[] = [], missing: string[] = [];
    for (const component of chain) {
      if (missing.length > 0) { missing.push(component); continue; }
      try {
        const info = use.lstat(component);
        if (info.isSymbolicLink() || !info.isDirectory()) refuseAt("not a plain directory", component);
        existing.push(component);
      } catch (error) {
        if (ownErrorField(error, "code") !== "ENOENT") refuseAt(`lstat failed (${String(ownErrorField(error, "code"))})`, component);
        missing.push(component);
      }
    }
    const dataExists = existing[existing.length - 1] === target;
    const ancestors = dataExists ? existing.slice(0, -1) : existing;
    // The directories this repairs: the data root's parent (`.omega` or /data) and `bridge`, each only if it exists.
    const bridgeDir = path.basename(path.dirname(target)) === "bridge" ? path.dirname(target) : undefined;
    const rootDir = bridgeDir === undefined ? undefined : path.dirname(bridgeDir);
    const repairable = [...(rootDir !== undefined && (path.basename(rootDir) === ".omega" || rootDir === "/data") ? [rootDir] : []), ...(bridgeDir === undefined ? [] : [bridgeDir])]
      .filter((candidate) => ancestors.includes(candidate));
    const canSearch = (info: ChildDataDirStat): boolean => (info.mode & 0o001) !== 0 || (info.gid === owner.gid && (info.mode & 0o010) !== 0);
    // Not the child's, not writable by others, and not writable by a group other than root's or the host's (stands in for an ACL check, which Node cannot read).
    const unsafe = (info: ChildDataDirStat): boolean => (info.uid !== 0 && info.uid !== use.current.uid) || info.uid === owner.uid || (info.mode & 0o002) !== 0
      || (info.gid === owner.gid && (info.mode & 0o020) !== 0) || ((info.mode & 0o020) !== 0 && info.gid !== 0 && info.gid !== use.current.gid);
    // 2. Each other existing ancestor: root's or the host's, which the child can neither write nor own, and can search.
    for (const ancestor of ancestors) {
      if (repairable.includes(ancestor)) continue;
      const info = use.lstat(ancestor);
      if (unsafe(info) || !canSearch(info)) refuseAt("an ancestor the child cannot search or that others may change", ancestor);
    }
    // 3. The repairable directories, walked from their parent through /proc/self/fd with no symlink followed, each judged before anything changes.
    interface Step { readonly dir: string; readonly descriptor: number; readonly info: ChildDataDirStat; readonly repair: boolean }
    const steps: Step[] = [];
    if (repairable.length > 0) {
      let parentDescriptor = openSync(path.dirname(repairable[0]!), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      opened.push(parentDescriptor);
      if (!use.fstat(parentDescriptor).isDirectory()) refuseAt("not a plain directory", path.dirname(repairable[0]!));
      for (const [index, dir] of repairable.entries()) {
        const descriptor = openSync(`/proc/self/fd/${parentDescriptor}/${path.basename(dir)}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        opened.push(descriptor);
        const info = use.fstat(descriptor);
        if (!info.isDirectory()) refuseAt("not a plain directory", dir);
        if (unsafe(info)) refuseAt("owned or writable by someone other than the host", dir);
        let repair = false;
        const searchable = canSearch(info);
        if (!searchable) {
          if (info.uid !== use.current.uid) refuseAt(use.current.uid === 0 ? "owned by another user" : "root-owned and the host is not root: the operator must make it searchable for the child's group", dir);
          if ((info.mode & 0o7777) !== 0o700) refuseAt("its mode is not 0700: the operator must fix it", dir);
          repair = true;
        }
        // Exposure, on every start: what else lives in a directory the child's group searches (or is about to) must not be reachable by others
        // or owned by the child's group. The one entry exempt is the next component of the real path to the data directory.
        const next = path.basename(chain[chain.indexOf(dir) + 1] ?? target);
        for (const name of readdirSync(dir)) {
          if (name === next) continue;
          const entryInfo = use.lstat(path.join(dir, name));
          // The child's own data directories (a bridge's, a Python auth worker's) are 0700 and its own: nothing else reaches them.
          if (dir === bridgeDir && CHILD_DATA_DIR_NAMES.includes(name) && entryInfo.isDirectory() && !entryInfo.isSymbolicLink() && entryInfo.uid === owner.uid && entryInfo.gid === owner.gid && (entryInfo.mode & 0o7777) === 0o700) continue;
          if ((entryInfo.mode & 0o007) !== 0 || entryInfo.gid === owner.gid) refuseAt("an entry is reachable by others or the child's group", path.join(dir, name));
        }
        steps.push({ dir, descriptor, info, repair });
        parentDescriptor = descriptor;
      }
    }
    // 4. An existing data directory is judged before anything is changed: a refusal leaves every owner and mode as it was.
    const claim = (): { readonly descriptor: number; readonly info: ChildDataDirStat } => {
      const descriptor = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      opened.push(descriptor);
      const info = use.fstat(descriptor);
      if (!info.isDirectory()) refuseAt("not a plain directory", target);
      if (info.uid !== owner.uid && (info.uid !== use.current.uid || readdirSync(target).length > 0)) refuseAt("the data directory is owned by another user or not empty", target);
      return { descriptor, info };
    };
    let data = dataExists ? claim() : undefined;
    // 5. Changes. Each missing ancestor is created one level at a time; each directory that needed repair goes to the child's group, 0710, owner unchanged.
    for (const component of dataExists ? [] : missing.slice(0, -1)) {
      mkdirSync(component, { mode: 0o700 });
      hostOwnedDirectory(component);
    }
    for (const step of steps) {
      if (!step.repair) continue;
      use.fchown(step.descriptor, step.info.uid, owner.gid);
      use.fchmod(step.descriptor, 0o710);
      try { use.log(`omega-bridge: bridge data directory ${step.dir}: ${modeText(step.info.mode)} group ${step.info.gid} -> 0710 group ${owner.gid}`); } catch { /* logging never decides */ }
    }
    // 6. The data directory itself: the child's, 0700; already so, it is left alone.
    if (data === undefined) { mkdirSync(target, { mode: 0o700 }); data = claim(); }
    if (!(data.info.uid === owner.uid && data.info.gid === owner.gid && (data.info.mode & 0o7777) === 0o700)) {
      use.fchown(data.descriptor, owner.uid, owner.gid);
      use.fchmod(data.descriptor, 0o700);
    }
  } catch (error) {
    // A failure no check named (an open or a change that failed) is logged by its error code; the client sees only the fixed message.
    if (!logged) { try { use.log(`omega-bridge: bridge data directory refused: ${String(ownErrorField(error, "code") ?? "an error")}: ${path.resolve(dataDir)}`); } catch { /* logging never decides */ } }
    throw new Error(DATA_DIR_REFUSED);
  }
  finally { for (const descriptor of opened) { try { closeSync(descriptor); } catch { /* already closed */ } } }
}

/** The data directory names under `bridge/` that a hand-off child owns: a bridge's `process` and the Python auth worker's `auth-python`. */
const CHILD_DATA_DIR_NAMES: readonly string[] = ["process", "auth-python"];
/** The Python auth worker's own child-owned data directory beside the bridge's, used as its HOME and TMPDIR. */
export function bridgeAuthDataDir(dataRoot: string): string { return path.join(dataRoot, "auth-python"); }
const CHILD_PRIVILEGES_REFUSED = "bridge child privileges refused";
/** The one program a hand-off start runs the child through (util-linux): an absolute path with no PATH lookup. */
export const BRIDGE_SETPRIV = "/usr/bin/setpriv";
const STATUS_POLL_MS = 10;
const STATUS_POLLS = 200;
/**
 * The setpriv arguments of a hand-off start. setpriv runs as the child's uid (Node's spawn {uid, gid} drops the groups and ids in the fork,
 * before the only exec), so every operation here is allowed unprivileged: no-new-privs, and empty inheritable and ambient sets. The bounding
 * set is the host's own, narrowed by whoever launched the host; setpriv does not touch it (that would need CAP_SETPCAP).
 */
export function setprivArguments(): string[] {
  return ["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--"];
}
/** The value of the first line of /proc/<pid>/status named `name`, or undefined. Keys are read from a Map built here, not from the text's own shape. */
function statusField(text: string, name: string): string | undefined {
  const found = new Map<string, string>();
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0 && !found.has(line.slice(0, colon))) found.set(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return found.get(name);
}
/** The unsigned value of a hex capability mask, or undefined when it is not one. */
function capabilityMask(text: string | undefined): bigint | undefined {
  return text !== undefined && /^[0-9a-fA-F]{1,16}$/.test(text) ? BigInt(`0x${text}`) : undefined;
}
/** The id fields of a Uid or Gid status line: real, effective, saved, filesystem. */
function idFieldsAre(text: string | undefined, id: number): boolean {
  if (text === undefined) return false;
  const items = text.split(/\s+/).filter((item) => item !== "");
  return items.length === 4 && items.every((item) => item === String(id));
}
/**
 * The first status field that is not what a dropped child has: NoNewPrivs 1; CapEff, CapPrm, CapInh and CapAmb all zero; CapBnd a subset of the
 * host's own (`hostBounding`); all four Uid and Gid fields the child's; supplementary groups empty or only the child's gid. Returns the field's
 * name, or undefined when every field matches.
 */
export function childPrivilegeMismatch(text: string, owner: BridgeChildOwner, hostBounding: bigint): string | undefined {
  if (statusField(text, "NoNewPrivs") !== "1") return "NoNewPrivs";
  for (const name of ["CapEff", "CapPrm", "CapInh", "CapAmb"]) {
    const value = statusField(text, name);
    if (value === undefined || !/^0+$/.test(value)) return name;
  }
  const bounding = capabilityMask(statusField(text, "CapBnd"));
  if (bounding === undefined || (bounding & ~hostBounding) !== 0n) return "CapBnd";
  if (!idFieldsAre(statusField(text, "Uid"), owner.uid)) return "Uid";
  if (!idFieldsAre(statusField(text, "Gid"), owner.gid)) return "Gid";
  const groups = statusField(text, "Groups");
  if (groups === undefined) return "Groups";
  if (!groups.split(/\s+/).filter((item) => item !== "").every((item) => item === String(owner.gid))) return "Groups";
  return undefined;
}

/** Test seams for startBridgeProcessWithSeams: the spawn call, the data-directory preparation, the setpriv access check, the status reads and the log. */
export interface BridgeProcessSeams {
  readonly spawn?: typeof spawn;
  readonly prepareChildDataDirs?: (dataDir: string, owner: BridgeChildOwner) => void;
  /** accessSync-shaped; throws when the path is not executable. */
  readonly access?: (file: string, mode: number) => void;
  /** The text of /proc/<pid>/status (a pid, or "self" for the host); throws when it cannot be read. */
  readonly readStatus?: (pid: number | "self") => string;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

/** What startBridgeProcess takes. */
export interface BridgeProcessOptions {
  readonly command: BridgeCommand;
  readonly root: string;
  /** OMEGA_BRIDGE_DATA: created (0700) if missing. */
  readonly dataDir: string;
  /** Where named values are read from (the worker's environment). */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /**
   * Where the host's trace relay reads its credential and destination (FI_API_KEY, FI_SECRET_KEY, FI_BASE_URL): the host's launch snapshot,
   * so a value the project or a session wrote into `environment` changes neither. Absent: `environment` (a caller with no project env).
   */
  readonly relayEnvironment?: Readonly<Record<string, string | undefined>>;
  /** Where decoded output goes (default: this process's stderr); pipe identity keeps streaming sinks independent. */
  readonly output?: (text: string, pipe?: "stdout" | "stderr") => void;
  /** Called once when output drains or is abandoned on exit, including failed starts, so a streaming sink can flush. */
  readonly outputClosed?: () => void;
  /** Passed to the child as OMEGA_BRIDGE_DEBUG_PORT / OMEGA_BRIDGE_DEBUG_WAIT; absent means neither variable exists. */
  readonly debug?: BridgeDebug;
  /** The uid and gid to run the child as; default: the host configuration (OMEGA_BRIDGE_CHILD_UID and _GID), else the host's own. Never from a request. */
  readonly childOwner?: BridgeChildOwner;
  /**
   * Host configuration (bridgeHostConfiguration: the admin and key PATHS, the helper interpreter, the child uid and gid), read
   * ONLY by the host-side provisioning step and never given to the child. A bridge whose own environment is reduced (automatic
   * discovery) still gets its own per-deployment role from it. Without admin configuration there is no Postgres, never a shared URI.
   */
  readonly hostConfiguration: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * The first half of every hand-off start (bridge children and the Python auth worker share it): the host itself must run with
 * no_new_privs (Node cannot set it on itself), its CapBnd must be readable and /usr/bin/setpriv executable, all checked before anything
 * is created; then the data directory is prepared for the child. Returns the host's bounding set, which the child's must stay within.
 * Refuses with the one fixed error after logging the specific reason through `note`.
 */
export function handOffPreflight(owner: BridgeChildOwner, dataDir: string, seams: BridgeProcessSeams, note: (line: string) => void): bigint {
  const readStatus = seams.readStatus ?? ((pid: number | "self"): string => readFileSync(`/proc/${pid}/status`, "utf8"));
  let hostStatus: string | undefined;
  try { hostStatus = readStatus("self"); } catch { hostStatus = undefined; }
  if (hostStatus === undefined || statusField(hostStatus, "NoNewPrivs") !== "1") { note("omega-bridge: bridge child start refused: host is not running with no_new_privs"); throw new Error(CHILD_PRIVILEGES_REFUSED); }
  // The host's own bounding set: a child's must be a subset of it. A missing setpriv refuses here too, before any directory is made.
  const hostBounding = capabilityMask(statusField(hostStatus, "CapBnd"));
  if (hostBounding === undefined) { note("omega-bridge: bridge child start refused: host CapBnd is not readable"); throw new Error(CHILD_PRIVILEGES_REFUSED); }
  try { (seams.access ?? accessSync)(BRIDGE_SETPRIV, constants.X_OK); }
  catch { note(`omega-bridge: bridge child start refused: ${BRIDGE_SETPRIV} is missing or not executable`); throw new Error(CHILD_PRIVILEGES_REFUSED); }
  (seams.prepareChildDataDirs ?? prepareChildDataDirs)(dataDir, owner);
  return hostBounding;
}

/**
 * The second half: starts `argv` through setpriv, run as `owner` (Node's spawn {uid, gid}), in its own process group, then checks the child's
 * /proc status (verifyChildPrivileges). A refused child's group is killed and the start refused. Returns the child and the stderr read
 * during the check, for the caller to replay.
 */
export async function spawnHandOff(
  owner: BridgeChildOwner, hostBounding: bigint, argv: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  seams: BridgeProcessSeams, note: (line: string) => void
): Promise<{ readonly child: ChildProcess; readonly early: Buffer[] }> {
  const readStatus = seams.readStatus ?? ((pid: number | "self"): string => readFileSync(`/proc/${pid}/status`, "utf8"));
  // A hand-off child starts through setpriv, which runs as the child (spawn options below) and drops no-new-privs and the inheritable and ambient sets.
  const child = (seams.spawn ?? spawn)(BRIDGE_SETPRIV, [...setprivArguments(), ...argv], {
    cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true, detached: process.platform !== "win32",
    // libuv drops the groups and ids in the fork, before the exec, so setpriv (and anything the child's env could load into it) does not run as the host.
    uid: owner.uid, gid: owner.gid
  });
  const verdict = await verifyChildPrivileges(child, owner, hostBounding, readStatus, seams.sleep, note);
  if (verdict.reason !== undefined) throw new Error(CHILD_PRIVILEGES_REFUSED);
  return { child, early: verdict.early };
}

/** A hand-off child with its process-group handling: a kill that fails for any reason but ESRCH refuses every further start. */
export interface HandOffProcess {
  readonly child: ChildProcess;
  /** The stderr read while the child's privileges were checked. */
  readonly early: Buffer[];
  /** Signals the child's whole process group (its descendants too). */
  killGroup(signal: NodeJS.Signals): void;
  /** SIGTERM to the group, then SIGKILL after the grace period. */
  stop(): void;
  /** Settles when the child has exited and its group was killed. */
  readonly exited: Promise<BridgeExit>;
}

/**
 * Starts `argv` as `owner` through the hand-off a bridge child takes (the preflight, the setpriv spawn as the child and the per-child
 * status check are the shared helpers; the group handle below is this function's own). The group is owned by this process (an owner signal or exit kills it), and a
 * stop-all (a deployment data erase) stops it with the bridge children.
 */
export async function startHandOffProcess(
  owner: BridgeChildOwner, argv: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly dataDir: string },
  seams: BridgeProcessSeams = {}
): Promise<HandOffProcess> {
  if (startRefusals > 0) throw new BridgeCommandError(STARTS_REFUSED);
  const log = seams.log ?? ((line: string): void => { process.stderr.write(`${line}\n`); });
  const note = (line: string): void => { try { log(line); } catch { /* A logging failure changes nothing. */ } };
  const hostBounding = handOffPreflight(owner, options.dataDir, seams, note);
  const { child, early } = await spawnHandOff(owner, hostBounding, argv, options, seams, note);
  let ended: BridgeExit | undefined, stopTimer: ReturnType<typeof setTimeout> | undefined;
  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined || ended !== undefined) return;
    try { process.kill(-child.pid, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") { startRefusals += 1; note(`omega-bridge: bridge child kill failed: ${String((error as NodeJS.ErrnoException).code ?? "an error")}: further starts are refused`); }
    }
  };
  const onExit = (): void => { if (ended === undefined) killGroup("SIGKILL"); };
  const releaseGroup = ownBridgeGroup(killGroup);
  process.once("exit", onExit);
  const exited = new Promise<BridgeExit>((resolve) => {
    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (ended !== undefined) return;
      killGroup("SIGKILL");
      ended = { code, signal };
      clearTimeout(stopTimer);
      process.removeListener("exit", onExit);
      releaseGroup();
      liveBridgeProcesses.delete(handle);
      resolve(ended);
    };
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => settle(code, signal));
    child.once("error", () => settle(null, null));
  });
  const handle: HandOffProcess & { stop(): void } = {
    child, early, killGroup, exited,
    stop: () => {
      if (ended !== undefined || stopTimer !== undefined) return;
      killGroup("SIGTERM");
      stopTimer = setTimeout(() => { if (ended === undefined) killGroup("SIGKILL"); }, STOP_GRACE_MS).unref();
    }
  };
  liveBridgeProcesses.add(handle);
  return handle;
}

/**
 * Reads /proc/<pid>/status of a just-spawned hand-off child, retrying (bounded at about 2 s) while setpriv execs the program. A mismatch, an
 * unreadable status, a missing pid or an exited child kills the child's group and returns the reason after logging the field (with the exit code
 * or signal and setpriv's last stderr line). On a pass it returns the stderr chunks read meanwhile, so the caller can replay them to its sink.
 * A group kill that fails for any reason but ESRCH is logged and refuses every further start.
 */
async function verifyChildPrivileges(child: ChildProcess, owner: BridgeChildOwner, hostBounding: bigint, read: (pid: number) => string, sleepSeam: BridgeProcessSeams["sleep"], note: (line: string) => void): Promise<{ readonly reason: string } | { readonly reason?: undefined; readonly early: Buffer[] }> {
  const sleep = sleepSeam ?? ((milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); }));
  child.on("error", () => undefined);
  const early: Buffer[] = [];
  let stderrTail = "";
  const collect = (chunk: Buffer | string): void => {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    early.push(buffer);
    stderrTail = (stderrTail + buffer.toString("utf8")).slice(-OUTPUT_TAIL);
  };
  child.stderr?.on("data", collect);
  const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  let reason = "pid";
  const pid = child.pid;
  if (pid !== undefined) {
    for (let attempt = 0; attempt < STATUS_POLLS; attempt += 1) {
      if (exited()) { reason = "child exited"; break; }
      let text: string | undefined;
      try { text = read(pid); } catch { reason = "status unreadable"; }
      if (text !== undefined) {
        const mismatch = childPrivilegeMismatch(text, owner, hostBounding);
        if (mismatch === undefined) {
          if (!exited()) { child.stderr?.removeListener("data", collect); return { early }; }
          reason = "child exited";
          break;
        }
        reason = mismatch;
      }
      await sleep(STATUS_POLL_MS);
    }
  }
  child.stderr?.removeListener("data", collect);
  if (pid !== undefined) {
    try { process.kill(-pid, "SIGKILL"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") { startRefusals += 1; note(`omega-bridge: bridge child kill failed: ${String((error as NodeJS.ErrnoException).code ?? "an error")}: further starts are refused`); }
    }
  }
  for (const stream of [child.stdin, child.stdout, child.stderr]) { try { stream?.destroy(); } catch { /* already closed */ } }
  const code = child.exitCode !== null ? ` exit code ${child.exitCode}` : child.signalCode !== null ? ` signal ${child.signalCode}` : "";
  const lastLine = stderrTail.split("\n").map((line) => line.trim()).filter((line) => line !== "").at(-1);
  note(`omega-bridge: bridge child start refused: ${reason}${code}${lastLine === undefined ? "" : `: ${lastLine.slice(0, 300)}`}`);
  return { reason };
}

/** Starts the process; see {@link bridgeCommandProblem}. Takes only its options: the test seams live on {@link startBridgeProcessWithSeams}. */
export function startBridgeProcess(options: BridgeProcessOptions): Promise<BridgeProcess> { return startBridgeProcessWithSeams(options, {}); }

/** Internal: startBridgeProcess with test seams. Not part of the package index. */
export async function startBridgeProcessWithSeams(options: BridgeProcessOptions, seams: BridgeProcessSeams): Promise<BridgeProcess> {
  if (startRefusals > 0) throw new BridgeCommandError(STARTS_REFUSED);
  const problem = bridgeCommandProblem(options.command, options.root);
  if (problem !== undefined) throw new BridgeCommandError(problem);
  // The platform's proxy settings are checked before anything is created.
  const platformProxy = bridgePlatformProxy(options.hostConfiguration);
  // A child that runs as another user gets its data directory prepared by the host first; otherwise the host's own owner-only directories.
  const hostEnvironment = bridgeHostEnvironment(options.environment, options.hostConfiguration);
  const childOwner = options.childOwner ?? bridgeChildOwner(hostEnvironment);
  const handOff = childOwner !== undefined && (childOwner.uid !== (process.getuid?.() ?? -1) || childOwner.gid !== (process.getgid?.() ?? -1));
  const log = seams.log ?? ((line: string): void => { process.stderr.write(`${line}\n`); });
  const note = (line: string): void => { try { log(line); } catch { /* logging never decides */ } };
  let hostBounding: bigint | undefined;
  if (handOff) hostBounding = handOffPreflight(childOwner, options.dataDir, seams, note);
  else ensureOwnerOnlyDataDirs(options.dataDir);
  const connection: BridgeConnection = { port: await freeLoopbackPort(), token: randomBytes(32).toString("hex") };
  // Restricted unless the operator's host configuration says single tenant; a child under its own identity (hand-off, Layout H) and a
  // platform-provisioned deployment stay restricted either way. The single-tenant name is read from the host configuration only.
  const singleTenant = options.hostConfiguration !== undefined && Object.hasOwn(options.hostConfiguration, BRIDGE_SERDE_SINGLE_TENANT_VARIABLE)
    && options.hostConfiguration[BRIDGE_SERDE_SINGLE_TENANT_VARIABLE] === "1";
  const platformProvisioned = Object.hasOwn(hostEnvironment, BRIDGE_PLATFORM_PROVISIONED_VARIABLE) && hostEnvironment[BRIDGE_PLATFORM_PROVISIONED_VARIABLE] === "1";
  const serdeRestricted = !singleTenant || handOff || platformProvisioned;
  const env = bridgeEnvironment(options.command, options.environment, connection, options.dataDir, options.debug, serdeRestricted);
  if (platformProxy.replace) {
    // The platform wins: every proxy name the project declared goes, in any case form, and the child carries the platform's set alone.
    const dropped = Object.keys(env).filter(isProxyName);
    for (const name of dropped) delete env[name];
    Object.assign(env, platformProxy.pass);
    if (dropped.length > 0) note(PROXY_REPLACED_NOTE);
  }
  // With a host admin database file, the child gets only its own role's URI file (see postgres-host.ts).
  const database = await provisionBridgePostgres({ environment: hostEnvironment, dataDir: options.dataDir, cwd: options.command.cwd, ...(childOwner === undefined ? {} : { childOwner }) });
  if (database) env[BRIDGE_POSTGRES_CHILD_FILE_VARIABLE] = database.file;
  const tracing = await startBridgeTraceRelay(options.relayEnvironment ?? options.environment).catch((error: unknown) => { database?.cleanup(); throw error; });
  if (tracing) Object.assign(env, tracing.environment);
  // Studio's loader says of a setting that its value is no secret as a whole, and which part of it is one (provider-setting-secrets.ts).
  const { ordinary, secretParts } = options.command as BridgeCommand & { readonly ordinary?: readonly string[]; readonly secretParts?: readonly string[] };
  const hidden = [connection.token, ...(secretParts ?? []), ...(tracing?.hidden ?? []), ...Object.values(platformProxy.pass).filter((value) => value.length >= 4), ...Object.values(platformProxy.pass).flatMap(bridgeProxyUserinfoSecrets).filter((value) => value.length >= 4), ...options.command.env.flatMap((name) => {
    const value = Object.hasOwn(options.environment, name) ? options.environment[name] : undefined;
    return typeof value === "string" && value.length >= 4 && ordinary?.includes(name) !== true && !/^(?:true|false|null|none)$/iu.test(value) ? [value] : [];
  })];
  const program = options.command.argv[0]!;
  const args = options.command.argv.slice(1);
  let child: ChildProcess;
  let earlyStderr: Buffer[] = [];
  if (startRefusals > 0) { tracing?.close(); database?.cleanup(); throw new BridgeCommandError(STARTS_REFUSED); }
  try {
    if (handOff) {
      // The shared hand-off spawn (also the Python auth worker's): setpriv run as the child, then the per-child status check.
      const started = await spawnHandOff(childOwner, hostBounding!, options.command.argv, { cwd: options.command.cwd, env }, seams, note);
      child = started.child;
      earlyStderr = started.early;
    } else {
      child = (seams.spawn ?? spawn)(program, args, { cwd: options.command.cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true, detached: process.platform !== "win32" });
    }
  } catch (error) { tracing?.close(); database?.cleanup(); throw error; }
  const write: NonNullable<typeof options.output> = options.output ?? ((text: string) => { process.stderr.write(text); });
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let outputEnded = false;
  let tail = "";
  const keepText = (text: string, pipe: "stdout" | "stderr"): void => {
    if (text === "") return;
    tail = (tail + text).slice(-OUTPUT_TAIL);
    write(text, pipe);
  };
  const closeOutput = (): void => {
    if (outputEnded) return;
    outputEnded = true;
    // Flush each decoder before the sink flushes its own per-pipe redactors.
    keepText(decoders.stdout.end(), "stdout");
    keepText(decoders.stderr.end(), "stderr");
    options.outputClosed?.();
  };
  const keep = (chunk: Buffer, pipe: "stdout" | "stderr"): void => {
    // The bounded exit fallback can abandon a descendant's still-open pipe; never write after the sink was flushed.
    if (outputEnded) return;
    keepText(decoders[pipe].write(chunk), pipe);
  };
  for (const chunk of earlyStderr) keep(chunk, "stderr");
  child.stdout?.on("data", (chunk: Buffer) => keep(chunk, "stdout"));
  child.stderr?.on("data", (chunk: Buffer) => keep(chunk, "stderr"));
  child.stdin?.on("error", () => undefined);
  let ended: BridgeExit | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const signalTree = (signal: NodeJS.Signals): void => {
    if (process.platform === "win32") { child.kill(signal); return; }
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  // The worker exiting can only send a synchronous signal; the dedicated group includes descendants.
  const onWorkerExit = (): void => {
    try { if (ended === undefined) signalTree("SIGKILL"); } catch { /* Exit cleanup cannot recover a refused group signal. */ }
  };
  const releaseGroup = ownBridgeGroup(signalTree);
  process.once("exit", onWorkerExit);
  const exited = new Promise<BridgeExit>((resolve) => {
    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (ended !== undefined) return;
      // A launcher can exit before its descendants; do not cancel escalation and leave them behind.
      try { if (process.platform !== "win32") signalTree("SIGKILL"); } catch { /* The leader's exit must still settle when signalling is refused. */ }
      ended = { code, signal };
      clearTimeout(stopTimer);
      tracing?.close();
      database?.cleanup();
      process.removeListener("exit", onWorkerExit);
      releaseGroup();
      closeOutput();
      resolve(ended);
    };
    // `close` comes once its output is read to the end (so its last line is in); a process whose output a child of its
    // own keeps open is counted as exited shortly after `exit` all the same.
    child.once("close", settle);
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      tracing?.close();
      setTimeout(() => settle(code, signal), 500).unref();
    });
    child.once("error", (error: Error) => {
      tail = (tail + `\n${error.message}`).slice(-OUTPUT_TAIL);
      settle(null, null);
    });
  });
  const bridgeProcess: BridgeProcess = {
    connection,
    exited,
    exit: () => ended,
    lastLine: () => lastBoundedLine(tail, hidden),
    hidden: () => hidden,
    traceStats: () => tracing?.stats() ?? { accepted: 0, forwarded: 0, dropped: 0 },
    stop: () => {
      tracing?.close();
      if (ended !== undefined || stopTimer !== undefined) return;
      signalTree("SIGTERM");
      stopTimer = setTimeout(() => { if (ended === undefined) signalTree("SIGKILL"); }, STOP_GRACE_MS).unref();
    }
  };
  liveBridgeProcesses.add(bridgeProcess);
  void exited.then(() => { liveBridgeProcesses.delete(bridgeProcess); });
  return bridgeProcess;
}

/**
 * OMEGA_BRIDGE_ENV_PASSTHROUGH: the operator's comma-separated list of names whose SERVER value a project child (a graph's agent
 * process, the Python auth worker) may take by declaring them (bridge.env, or the project's own env). Server configuration: a
 * project's manifest or files cannot set it (the worker reads it when its loader module loads, before any project env is applied).
 */
export const BRIDGE_ENV_PASSTHROUGH_VARIABLE = "OMEGA_BRIDGE_ENV_PASSTHROUGH";

/**
 * OMEGA_BRIDGE_DEPLOY_DECLARED_ENV: comma-separated list of user variable names explicitly passed
 * via `omega deploy --secret <NAME>` / `--env <NAME>=<VALUE>` / `--env-file`. Read once at worker
 * boot from the container environment (never from project files) so automatic framework discovery
 * bridges (e.g. LangGraph) forward the operator's declared secrets and settings to the graph
 * process while still scrubbing Omega/platform/runtime variables.
 */
export const BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE = "OMEGA_BRIDGE_DEPLOY_DECLARED_ENV";

/**
 * Operator-declared deployment variable names from OMEGA_BRIDGE_DEPLOY_DECLARED_ENV (anything that
 * is not a valid variable name is ignored). Unset or empty returns an empty list.
 */
export function bridgeDeployDeclaredEnv(environment: Readonly<Record<string, string | undefined>>): readonly string[] {
  const value = Object.hasOwn(environment, BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE) ? environment[BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE] : undefined;
  if (typeof value !== "string" || value.trim() === "") return [];
  return [...new Set(value.split(",").map((name) => name.trim()).filter((name) => isVariableName(name)))].sort();
}

/**
 * The operator allowlist: the names OMEGA_BRIDGE_ENV_PASSTHROUGH lists (anything that is not a variable name is ignored). Not set: an
 * empty list with per-deployment child identities (`layoutH`, a host running tenant projects), else undefined, no operator limit, so
 * a declared name takes the server's value as it always has.
 */
export function bridgeEnvPassthrough(environment: Readonly<Record<string, string | undefined>>, layoutH: boolean): ReadonlySet<string> | undefined {
  const value = Object.hasOwn(environment, BRIDGE_ENV_PASSTHROUGH_VARIABLE) ? environment[BRIDGE_ENV_PASSTHROUGH_VARIABLE] : undefined;
  if (typeof value !== "string") return layoutH ? new Set<string>() : undefined;
  return new Set(value.split(",").map((name) => name.trim()).filter((name) => isVariableName(name)));
}

/** What a project child's environment is built from: see {@link projectChildEnvironment}. */
export interface ProjectChildEnvironmentInput {
  /** Where the host's base names (BRIDGE_PASSED_VARIABLES) are read. */
  readonly base: Readonly<Record<string, string | undefined>>;
  /** The names the project declares: its own values' names and its bridge.env names. */
  readonly declared: readonly string[];
  /** The project's own values (manifest env, langgraph.json env and its env file). */
  readonly project: Readonly<Record<string, string>>;
  /** The server's environment, for the declared names the operator allows. */
  readonly server: Readonly<Record<string, string | undefined>>;
  /** bridgeEnvPassthrough: undefined, no operator limit. */
  readonly passthrough: ReadonlySet<string> | undefined;
  /** Names the child may not be given at all, whatever the allowlist says. */
  readonly refused?: (name: string) => boolean;
}

/**
 * The one builder of a project child's environment, by name (graph children and the Python auth worker): the host's base names that
 * are set, then each declared name with the SERVER's value when the operator allows it (no limit, or the name is on the allowlist) and
 * the server sets it, else the project's own value, else nothing; a refused name is left out, and a declared base name keeps the
 * host's value. `dropped` counts the declared names that got nothing (refused, or neither allowed nor given a value by the project).
 */
export function projectChildEnvironment(input: ProjectChildEnvironmentInput): { readonly env: Record<string, string>; readonly dropped: number } {
  const own = (from: Readonly<Record<string, string | undefined>>, name: string): string | undefined => {
    const value = Object.hasOwn(from, name) ? from[name] : undefined;
    return typeof value === "string" ? value : undefined;
  };
  const env = Object.create(null) as Record<string, string>;
  for (const name of BRIDGE_PASSED_VARIABLES) { const value = own(input.base, name); if (value !== undefined) env[name] = value; }
  let dropped = 0;
  for (const name of new Set(input.declared)) {
    if (input.refused?.(name) === true) { dropped += 1; continue; }
    if (BRIDGE_PASSED_VARIABLES.includes(name)) continue;
    const server = input.passthrough === undefined || input.passthrough.has(name) ? own(input.server, name) : undefined;
    const value = server ?? own(input.project, name);
    if (value === undefined) dropped += 1; else env[name] = value;
  }
  return { env, dropped };
}
