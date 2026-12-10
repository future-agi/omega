/**
 * The macOS launcher for orchestration scripts: `/usr/bin/sandbox-exec -p <profile> /bin/sh -c <constant> sh <cpu>
 * <nofile> <nproc> <node> <flags> -e <bootstrap>`. The profile denies by default and allows only what node needs to
 * start: process-exec of /bin/sh and the realpath'd node binary, file reads of the node binary, its dylibs and an
 * explicit list of system paths, and an explicit list of mach-lookup services. Network, file writes and process-fork
 * are denied after every allow, so no allow can widen them. The shell string is a constant that reads the limits and
 * the node argv from positional parameters only; the script bytes travel over stdin and appear in neither.
 *
 * Darwin does not reliably enforce RLIMIT_AS, so the parent bounds memory with an RSS watchdog that samples the
 * child's resident size and sends SIGKILL above the cap.
 *
 * This launcher is not reachable from the interpreter host: on darwin `resolveOrchestrationLauncher` returns
 * `sandbox_unavailable` (fi-sec option b), because a text-only profile test does not prove confinement at runtime.
 */
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type {
  OrchestrationLaunchCommand,
  OrchestrationLaunchSpec,
  OrchestrationLauncher,
  OrchestrationOsLimits
} from "./orchestration-script-launcher.js";
import { regExpTest } from "../own-fields.js";

/** The sandbox-exec binary the launcher runs. */
export const ORCHESTRATION_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

/** The shell that applies the limits and execs node; the only process-exec target besides node. */
export const ORCHESTRATION_DARWIN_SHELL_PATH = "/bin/sh";

/**
 * The `sh -c` program. Positional parameters: `$1` CPU seconds, `$2` open files, `$3` processes, then the node path
 * and its argv. It interpolates nothing: every value reaches `ulimit` or `exec` as one quoted parameter.
 */
export const ORCHESTRATION_DARWIN_SH_SCRIPT =
  'ulimit -t "$1" && ulimit -n "$2" && ulimit -u "$3" && shift 3 && unset PWD OLDPWD && exec "$@"';

/** One file-read rule of the profile: an SBPL path filter and why node needs it. */
export interface OrchestrationDarwinReadRule {
  readonly filter: "literal" | "subpath";
  readonly path: string;
  readonly purpose: string;
}

/** The system paths the profile lets the child read, besides the node binary and its dylibs. */
export const ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS: readonly OrchestrationDarwinReadRule[] = Object.freeze([
  Object.freeze({ filter: "literal", path: "/bin/sh", purpose: "the shell that applies the limits and execs node" }),
  Object.freeze({ filter: "subpath", path: "/usr/lib", purpose: "libSystem, libc++ and the other system dylibs" }),
  Object.freeze({ filter: "subpath", path: "/System/Library/Frameworks", purpose: "system frameworks node links, such as CoreFoundation" }),
  Object.freeze({ filter: "subpath", path: "/System/Library/PrivateFrameworks", purpose: "private frameworks the system frameworks load" }),
  Object.freeze({ filter: "subpath", path: "/System/Library/dyld", purpose: "the dyld shared cache (macOS 11 and 12)" }),
  Object.freeze({ filter: "subpath", path: "/System/Volumes/Preboot/Cryptexes/OS", purpose: "the dyld shared cache (macOS 13 and later)" }),
  Object.freeze({ filter: "subpath", path: "/private/var/db/dyld", purpose: "the dyld shared cache (macOS 10.15)" }),
  Object.freeze({ filter: "literal", path: "/dev/null", purpose: "the null device" }),
  Object.freeze({ filter: "literal", path: "/dev/random", purpose: "entropy for V8 and OpenSSL" }),
  Object.freeze({ filter: "literal", path: "/dev/urandom", purpose: "entropy for V8 and OpenSSL" }),
  Object.freeze({ filter: "literal", path: "/private/etc/localtime", purpose: "the local time zone link" }),
  Object.freeze({ filter: "subpath", path: "/private/var/db/timezone", purpose: "the time zone database the link points into" })
] as const satisfies readonly OrchestrationDarwinReadRule[]);

/**
 * Paths whose metadata (not contents) the child may read, so symlinks such as /etc and /var resolve. The ancestors
 * of every allowed literal path are added to these in the profile.
 */
export const ORCHESTRATION_DARWIN_METADATA_PATHS: readonly string[] = Object.freeze(["/", "/etc", "/var", "/private"]);

/** Every mach-lookup service the profile allows, by global name. */
export const ORCHESTRATION_DARWIN_MACH_SERVICES: readonly string[] = Object.freeze([
  "com.apple.logd",
  "com.apple.system.notification_center"
]);

/** The non-path allows of the profile, verbatim. */
export const ORCHESTRATION_DARWIN_OTHER_ALLOWS: readonly string[] = Object.freeze([
  "(allow sysctl-read)",
  "(allow process-info* (target self))",
  "(allow signal (target self))"
]);

/** The denies the profile closes with, verbatim; they follow every allow, so they take precedence. */
export const ORCHESTRATION_DARWIN_CLOSING_DENIES: readonly string[] = Object.freeze([
  "(deny network*)",
  "(deny file-write*)",
  "(deny process-fork)"
]);

/** The path classes the profile lets the child read, for the security record. */
export const ORCHESTRATION_DARWIN_PATH_CLASSES: readonly string[] = Object.freeze([
  "file-read*: the node binary, by realpath (literal)",
  "file-read*: the node binary's non-system dylibs given to the launcher, by path and realpath (literal)",
  ...ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS.map((rule) => `file-read*: ${rule.path} (${rule.filter}): ${rule.purpose}`),
  "file-read-metadata: /, /etc, /var, /private and the ancestor directories of every literal above (literal)",
  "process-exec: /bin/sh and the node binary's realpath (literal)"
]);

/** How the darwin launcher enforces each OS limit. */
export const ORCHESTRATION_DARWIN_ENFORCEMENT: Readonly<Record<keyof OrchestrationOsLimits, string>> = Object.freeze({
  cpuSeconds: "RLIMIT_CPU via ulimit -t in /bin/sh before exec",
  addressSpaceBytes: "not enforced by the OS on darwin (RLIMIT_AS is unreliable there); the parent's RSS watchdog bounds memory at memoryBytes",
  openFiles: "RLIMIT_NOFILE via ulimit -n in /bin/sh before exec",
  processes: "RLIMIT_NPROC via ulimit -u in /bin/sh before exec, and (deny process-fork) in the profile",
  memoryBytes: "RSS watchdog in the parent: ps -o rss= sampled every 200 ms, SIGKILL above the cap"
});

/** A launch the darwin launcher refuses: an unsafe path, a node binary that changed, or invalid limits. */
export class OrchestrationDarwinLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrchestrationDarwinLaunchError";
  }
}

const SBPL_SAFE_PATH = /^\/[\x20-\x21\x23-\x5b\x5d-\x7e]*$/u;

function sbplPath(value: string, what: string): string {
  if (!regExpTest(SBPL_SAFE_PATH, value) || path.posix.normalize(value) !== value || (value.length > 1 && value.endsWith("/"))) {
    throw new OrchestrationDarwinLaunchError(`${what} must be a normalized absolute path of printable ASCII without quotes or backslashes: ${JSON.stringify(value)}`);
  }
  return value;
}

function ancestors(file: string): string[] {
  const out: string[] = [];
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    out.push(dir);
    if (dir === "/") return out;
  }
}

const quoted = (value: string): string => `"${value}"`;

/**
 * The SBPL profile for one node binary. `nodePath` is the realpath'd node binary; `nodeLibraryPaths` are its
 * non-system dylibs (file paths, each read as a literal).
 * @throws OrchestrationDarwinLaunchError when a path is not a normalized absolute path of printable ASCII without
 * quotes or backslashes.
 */
export function orchestrationSandboxProfile(input: { readonly nodePath: string; readonly nodeLibraryPaths?: readonly string[] }): string {
  const nodePath = sbplPath(input.nodePath, "the node path");
  const libraries = [...new Set((input.nodeLibraryPaths ?? []).map((library) => sbplPath(library, "a node library path")))];
  const literals = [nodePath, ...libraries, ...ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS.filter((rule) => rule.filter === "literal").map((rule) => rule.path)];
  const metadata = [...new Set([...ORCHESTRATION_DARWIN_METADATA_PATHS, ...literals.flatMap(ancestors)])].sort();
  return [
    "(version 1)",
    "(deny default)",
    `(allow process-exec (literal ${quoted(ORCHESTRATION_DARWIN_SHELL_PATH)}) (literal ${quoted(nodePath)}))`,
    "(allow file-read*",
    `  (literal ${quoted(nodePath)})`,
    ...libraries.map((library) => `  (literal ${quoted(library)})`),
    ...ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS.map((rule) => `  (${rule.filter} ${quoted(rule.path)})`),
    ")",
    "(allow file-read-metadata",
    ...metadata.map((dir) => `  (literal ${quoted(dir)})`),
    ")",
    "(allow mach-lookup",
    ...ORCHESTRATION_DARWIN_MACH_SERVICES.map((service) => `  (global-name ${quoted(service)})`),
    ")",
    ...ORCHESTRATION_DARWIN_OTHER_ALLOWS,
    ...ORCHESTRATION_DARWIN_CLOSING_DENIES,
    ""
  ].join("\n");
}

/** What a resolved node binary looked like at resolve time, compared again right before spawn. */
export interface OrchestrationDarwinNodeIdentity {
  /** The path the caller gave. */
  readonly requested: string;
  /** Its realpath, the path the profile and argv use. */
  readonly realPath: string;
  /** The requested path itself (lstat): a symlink and its target, or a file. */
  readonly link: { readonly dev: number; readonly ino: number; readonly symlinkTarget: string | undefined };
  /** The real file (stat): device, inode, size and change time. */
  readonly file: { readonly dev: number; readonly ino: number; readonly size: number; readonly ctimeMs: number };
}

/** A resolved node binary with its identity, or why it was refused. */
export type OrchestrationDarwinNodeResolution =
  | { readonly ok: true; readonly path: string; readonly identity: OrchestrationDarwinNodeIdentity }
  | { readonly ok: false; readonly message: string };

function identify(requested: string): OrchestrationDarwinNodeResolution {
  if (!path.isAbsolute(requested)) return { ok: false, message: `the node path is not absolute: ${JSON.stringify(requested)}` };
  try {
    const link = lstatSync(requested);
    const symlinkTarget = link.isSymbolicLink() ? readlinkSync(requested) : undefined;
    const realPath = realpathSync.native(requested);
    sbplPath(realPath, "the node realpath");
    const real = statSync(realPath);
    const through = statSync(requested);
    if (!real.isFile()) return { ok: false, message: `the node realpath is not a regular file: ${realPath}` };
    if ((real.mode & 0o111) === 0) return { ok: false, message: `the node binary is not executable: ${realPath}` };
    if ((real.mode & 0o022) !== 0) return { ok: false, message: `the node binary is writable by group or others: ${realPath}` };
    if (through.dev !== real.dev || through.ino !== real.ino) return { ok: false, message: `the node path resolved to two different files while it was read: ${requested}` };
    return {
      ok: true,
      path: realPath,
      identity: {
        requested,
        realPath,
        link: { dev: link.dev, ino: link.ino, symlinkTarget },
        file: { dev: real.dev, ino: real.ino, size: real.size, ctimeMs: real.ctimeMs }
      }
    };
  } catch (error) {
    return { ok: false, message: `the node binary cannot be resolved: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Resolves the node binary through realpath and records its identity (the link's and the file's device and inode).
 * Refuses a relative path, a path that is not an executable regular file, a binary writable by group or others, a
 * realpath the profile cannot quote, and a path that resolves to two files while it is read.
 */
export function resolveDarwinNodeBinary(execPath: string): OrchestrationDarwinNodeResolution {
  return identify(execPath);
}

/**
 * Why the node binary differs from its resolved identity, or undefined when it matches. Run right before spawn:
 * a symlink whose target changed, a path that resolves elsewhere, or a real file replaced or modified is refused.
 */
export function darwinNodeBinaryChange(identity: OrchestrationDarwinNodeIdentity): string | undefined {
  const again = identify(identity.requested);
  if (!again.ok) return again.message;
  const current = again.identity;
  if (current.link.symlinkTarget !== identity.link.symlinkTarget) {
    return `the node symlink ${identity.requested} points to ${JSON.stringify(current.link.symlinkTarget)}, it pointed to ${JSON.stringify(identity.link.symlinkTarget)}`;
  }
  if (current.realPath !== identity.realPath) return `the node path resolves to ${current.realPath}, it resolved to ${identity.realPath}`;
  if (current.link.dev !== identity.link.dev || current.link.ino !== identity.link.ino) return `the node path ${identity.requested} was replaced`;
  const [a, b] = [identity.file, current.file];
  if (a.dev !== b.dev || a.ino !== b.ino) return `the node binary ${identity.realPath} was replaced`;
  if (a.size !== b.size || a.ctimeMs !== b.ctimeMs) return `the node binary ${identity.realPath} was modified`;
  return undefined;
}

/** Options of the darwin launcher. */
export interface DarwinOrchestrationLauncherOptions {
  /** Non-system dylibs of the node binary (for example a package manager's libuv or ICU); each is read by path and realpath. */
  readonly nodeLibraryPaths?: readonly string[];
}

function limitArg(value: number, name: string): string {
  if (!Number.isSafeInteger(value) || value < 1) throw new OrchestrationDarwinLaunchError(`the ${name} limit must be a positive integer, got ${String(value)}`);
  return String(value);
}

/**
 * The sandbox-exec launcher for one node binary. The binary is resolved here and checked again in each `command()`;
 * a changed binary makes `command()` throw.
 * @throws OrchestrationDarwinLaunchError when the node binary or a library path cannot be resolved or quoted.
 */
export function darwinOrchestrationLauncher(nodePath: string, options: DarwinOrchestrationLauncherOptions = {}): OrchestrationLauncher {
  const node = resolveDarwinNodeBinary(nodePath);
  if (!node.ok) throw new OrchestrationDarwinLaunchError(node.message);
  const libraries = (options.nodeLibraryPaths ?? []).flatMap((library) => {
    const given = sbplPath(library, "a node library path");
    let real: string;
    try {
      real = sbplPath(realpathSync.native(given), "a node library realpath");
    } catch (error) {
      if (error instanceof OrchestrationDarwinLaunchError) throw error;
      throw new OrchestrationDarwinLaunchError(`a node library cannot be resolved: ${given}`);
    }
    return real === given ? [given] : [given, real];
  });
  const profile = orchestrationSandboxProfile({ nodePath: node.path, nodeLibraryPaths: libraries });
  return {
    kind: "sandbox-exec",
    enforcement: ORCHESTRATION_DARWIN_ENFORCEMENT,
    command(spec: OrchestrationLaunchSpec): OrchestrationLaunchCommand {
      const change = darwinNodeBinaryChange(node.identity);
      if (change !== undefined) throw new OrchestrationDarwinLaunchError(`refusing to launch: ${change}`);
      return {
        file: ORCHESTRATION_SANDBOX_EXEC_PATH,
        args: [
          "-p",
          profile,
          ORCHESTRATION_DARWIN_SHELL_PATH,
          "-c",
          ORCHESTRATION_DARWIN_SH_SCRIPT,
          "sh",
          limitArg(spec.limits.cpuSeconds, "cpuSeconds"),
          limitArg(spec.limits.openFiles, "openFiles"),
          limitArg(spec.limits.processes, "processes"),
          node.path,
          ...spec.nodeArgs,
          "-e",
          spec.bootstrapSource
        ],
        env: {}
      };
    }
  };
}

/** The default RSS sampling interval of the watchdog. */
export const ORCHESTRATION_RSS_WATCHDOG_INTERVAL_MS = 200;

/** Why the watchdog killed the child: its RSS was over the cap, or the sampler failed so the cap could not be checked. */
export type OrchestrationRssKillReason = "over_cap" | "unmeasurable";

/** Options of the RSS watchdog. */
export interface OrchestrationRssWatchdogOptions {
  /** Milliseconds between samples (default 200). */
  readonly intervalMs?: number;
  /** The child's RSS in bytes, or undefined when the process is gone (default: `ps -o rss= -p <pid>`). */
  readonly sample?: (pid: number) => number | undefined | Promise<number | undefined>;
}

const PS_PATHS = ["/bin/ps", "/usr/bin/ps"] as const;

/**
 * Samples a process's resident size with `ps -o rss= -p <pid>` (from /bin or /usr/bin, empty env).
 * @returns The RSS in bytes, or undefined when no such process exists.
 * @throws Error when ps is missing or prints something other than a count.
 */
export function sampleOrchestrationChildRss(pid: number): Promise<number | undefined> {
  const ps = PS_PATHS.find((candidate) => existsSync(candidate));
  if (ps === undefined) return Promise.reject(new Error("ps is not in /bin or /usr/bin"));
  return new Promise((resolve, reject) => {
    execFile(ps, ["-o", "rss=", "-p", String(pid)], { env: {}, timeout: 2000, windowsHide: true }, (error, stdout) => {
      const text = String(stdout).trim();
      if (error !== null) {
        if (text === "" && error.code === 1) resolve(undefined);
        else reject(error);
        return;
      }
      if (!/^\d+$/u.test(text)) {
        reject(new Error(`ps printed an unexpected RSS: ${JSON.stringify(text.slice(0, 80))}`));
        return;
      }
      resolve(Number(text) * 1024);
    });
  });
}

/**
 * Samples the child's RSS every `intervalMs` and sends it SIGKILL when the RSS is over `capBytes`, or when a sample
 * fails (the cap cannot be checked). Sampling stops when the sampler reports the process gone, after a kill, or on
 * `stop()`. `onKill` receives the RSS that triggered the kill (NaN when unmeasurable) and the reason.
 */
export function startRssWatchdog(
  pid: number,
  capBytes: number,
  onKill: (rssBytes: number, reason: OrchestrationRssKillReason) => void,
  options: OrchestrationRssWatchdogOptions = {}
): { stop(): void } {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new RangeError(`the watched pid must be a positive integer, got ${String(pid)}`);
  if (!Number.isFinite(capBytes) || capBytes < 1) throw new RangeError(`the RSS cap must be a positive number of bytes, got ${String(capBytes)}`);
  const intervalMs = options.intervalMs ?? ORCHESTRATION_RSS_WATCHDOG_INTERVAL_MS;
  const sample = options.sample ?? sampleOrchestrationChildRss;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const kill = (rssBytes: number, reason: OrchestrationRssKillReason): void => {
    stopped = true;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process exited between the sample and the kill.
    }
    onKill(rssBytes, reason);
  };
  const tick = async (): Promise<void> => {
    let rss: number | undefined;
    try {
      rss = await sample(pid);
    } catch {
      if (!stopped) kill(Number.NaN, "unmeasurable");
      return;
    }
    if (stopped) return;
    if (rss === undefined) {
      stopped = true;
      return;
    }
    if (!Number.isFinite(rss) || rss < 0) return kill(Number.NaN, "unmeasurable");
    if (rss > capBytes) return kill(rss, "over_cap");
    timer = setTimeout(() => void tick(), intervalMs);
    timer.unref();
  };
  void tick();
  return {
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}
