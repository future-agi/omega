/**
 * sandbox-orphan-reap.ts — the processes a local sandbox's commands leave running. A command's shell can exit while a
 * background process it started keeps running (`sleep 300 &`); the call returns, and the process lives on in the
 * command's process group, in the session the detached spawn opened (its id is the command's pid). `LocalSandbox.dispose()`
 * kills what was left in each such group with SIGKILL, and the runtime records each process it killed as a
 * `shell.orphan_reaped` trace event: its pid and its command name, no arguments.
 *
 * When a command settles, the processes then left in its group and session are recorded with their start times;
 * `dispose()` kills only those, each by its pid and only while that pid still has the same start time, so a process that
 * reuses a pid or a group id is left alone. When every command exited cleanly with no surviving group members and no
 * background/daemonized spawn was requested, `dispose()` skips scanning the host process table entirely.
 */
import { execFile, execFileSync, spawnSync } from "./own-programs.js";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

import { legacyServiceLifetime } from "./effort-policy/service-leases.js";

function shouldPreserveContainerServices(): boolean {
  const container = process.platform === "linux" && (existsSync("/.dockerenv") || existsSync("/run/.containerenv"));
  return legacyServiceLifetime(container, process.env.OMEGA_KEEP_CONTAINER_SERVICES) === "handoff";
}
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LINUX_LANDLOCK_EXEC_SCRIPT, LINUX_LANDLOCK_PYTHON_FLAGS, linuxPython3Path } from "./sandbox-linux-landlock.js";

const execFileAsync = promisify(execFile);

/** Environment variable injected into local sandbox commands so even double-fork `setsid()` daemons can be reaped cleanly. */
export const SANDBOX_REAP_TOKEN_ENV = "_OMEGA_SBX_REAP_ID";

/** Per-sandbox unique reap token used to discover detached/setsid descendants across process groups. */
const sandboxReapTokens = new WeakMap<object, string>();

/** Sandboxes that ran a command which left surviving group members or could have detached a daemon. */
const sandboxNeedsTokenScan = new WeakSet<object>();

/** Return (creating if absent) the unique reap token for `sandbox`. */
export function getSandboxReapToken(sandbox: object): string {
  let token = sandboxReapTokens.get(sandbox);
  if (token === undefined) {
    token = randomBytes(12).toString("hex");
    sandboxReapTokens.set(sandbox, token);
  }
  return token;
}

/** A process a sandbox's `dispose()` killed because a command left it running: its pid and its command name, no arguments. */
export interface SandboxReapedOrphan {
  /** The process id. */
  readonly pid: number;
  /** The program name the kernel reports for it (`sleep`), cut at its first space, or the command's program when the platform lists none. */
  readonly command: string;
}

/** A process a command left running, as seen when the command settled: its pid, its start time and its name. */
interface LeftProcess extends SandboxReapedOrphan {
  /** The start time `/proc/<pid>/stat` (Linux) or `ps lstart` (macOS/BSD) reports; a reused pid has another one. */
  readonly startTime?: string;
}

/** Read the OS process start-time token for a single PID on macOS/BSD (`ps -o lstart=`). */
function bsdStartTime(pid: number): string | undefined {
  if (process.platform === "linux" || process.platform === "win32" || pid <= 0) return undefined;
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Async version of `bsdStartTime` so dispose never blocks the event loop on macOS/BSD. */
async function bsdStartTimeAsync(pid: number): Promise<string | undefined> {
  if (process.platform === "linux" || process.platform === "win32" || pid <= 0) return undefined;
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 500
    });
    const out = stdout.trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** A tracked non-service process group spawned by a sandbox command. */
interface TrackedGroup {
  readonly pgid: number;
  readonly command: string;
  readonly settledAtMs: number;
}

/** What each local sandbox's commands left running, recorded when each command settled. */
const leftProcesses = new WeakMap<object, LeftProcess[]>();
/** All non-service process groups spawned by a local sandbox that still had members at settle time. */
const trackedGroups = new WeakMap<object, TrackedGroup[]>();
/** The process groups of the commands a local sandbox runs now. */
const runningGroups = new WeakMap<object, Set<number>>();
/** What each sandbox's `dispose()` reaped, kept for the runtime to take for the run's trace. */
const sandboxReapedOrphans = new WeakMap<object, SandboxReapedOrphan[]>();

/** True while some process is in the process group `pgid`. */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The first space-free part of a process name, at most 15 characters, so a name a process set for itself carries no arguments. */
function commandName(name: string): string {
  return (name.trim().split(/\s+/)[0] ?? "").slice(0, 15);
}

function parseProcStat(stat: string): { state: string; pgrp: number; session: number; startTime: string; name: string } {
  // pid (comm) state ppid pgrp session ... starttime (field 22): the name can hold spaces and parentheses, so read from its last ")".
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  return { state: fields[0] ?? "", pgrp: Number(fields[2]), session: Number(fields[3]), startTime: fields[19] ?? "", name: stat.slice(stat.indexOf("(") + 1, close) };
}

/** `/proc/<pid>/stat` read as { state, pgrp, session, startTime, name }, or undefined. */
function procStat(pid: string): { state: string; pgrp: number; session: number; startTime: string; name: string } | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  return parseProcStat(stat);
}

/** Async `/proc/<pid>/stat` read so dispose scans never block the event loop. */
async function procStatAsync(pid: string): Promise<{ state: string; pgrp: number; session: number; startTime: string; name: string } | undefined> {
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  return parseProcStat(stat);
}

/** The live processes of process group `pgid` in session `pgid` (the session the detached spawn opened). */
function groupMembers(pgid: number, program: string): LeftProcess[] {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  if (process.platform !== "linux") {
    if (!groupExists(pgid)) return [];
    if (process.platform !== "win32") {
      try {
        const out = execFileSync("ps", ["-axo", "pid=,pgid=,comm="], {
          encoding: "utf8",
          timeout: 500,
          stdio: ["ignore", "pipe", "ignore"]
        });
        const matched: LeftProcess[] = [];
        for (const line of out.split(/\r?\n/u)) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/u);
          if (!m) continue;
          const pid = Number(m[1]);
          const procPgid = Number(m[2]);
          if (procPgid !== pgid || pid <= 0 || pid === process.pid) continue;
          const startTime = bsdStartTime(pid);
          matched.push({
            pid,
            command: commandName(path.basename(m[3]!)),
            ...(startTime !== undefined ? { startTime } : {})
          });
        }
        if (matched.length > 0) return matched;
      } catch {
        // Fall back to process-group signaling when `ps` is unavailable.
      }
    }
    return [{ pid: -pgid, command: commandName(program) }];
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const members: LeftProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = procStat(entry);
    if (stat === undefined || stat.state === "Z" || stat.pgrp !== pgid || stat.session !== pgid) continue;
    members.push({ pid: Number(entry), command: commandName(stat.name), startTime: stat.startTime });
  }
  return members;
}

const PROC_SCAN_BATCH_SIZE = 32;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Async version of `groupMembers` used by `reapLocalSandboxCommandGroups`. */
async function groupMembersAsync(pgid: number, program: string): Promise<LeftProcess[]> {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  if (process.platform !== "linux") {
    if (!groupExists(pgid)) return [];
    if (process.platform !== "win32") {
      try {
        const { stdout } = await execFileAsync("ps", ["-axo", "pid=,pgid=,comm="], {
          encoding: "utf8",
          timeout: 500
        });
        const matched: LeftProcess[] = [];
        for (const line of stdout.split(/\r?\n/u)) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/u);
          if (!m) continue;
          const pid = Number(m[1]);
          const procPgid = Number(m[2]);
          if (procPgid !== pgid || pid <= 0 || pid === process.pid) continue;
          const startTime = await bsdStartTimeAsync(pid);
          matched.push({
            pid,
            command: commandName(path.basename(m[3]!)),
            ...(startTime !== undefined ? { startTime } : {})
          });
        }
        if (matched.length > 0) return matched;
      } catch {
        // Fall back to process-group signaling when `ps` is unavailable.
      }
    }
    return [{ pid: -pgid, command: commandName(program) }];
  }
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return [];
  }
  const pids = entries.filter((entry) => /^\d+$/.test(entry));
  const members: LeftProcess[] = [];
  for (let i = 0; i < pids.length; i += PROC_SCAN_BATCH_SIZE) {
    const batch = pids.slice(i, i + PROC_SCAN_BATCH_SIZE);
    const stats = await Promise.all(batch.map((entry) => procStatAsync(entry)));
    for (let j = 0; j < batch.length; j += 1) {
      const stat = stats[j];
      if (stat === undefined || stat.state === "Z" || stat.pgrp !== pgid || stat.session !== pgid) continue;
      members.push({ pid: Number(batch[j]), command: commandName(stat.name), startTime: stat.startTime });
    }
    if (i + PROC_SCAN_BATCH_SIZE < pids.length) {
      await yieldEventLoop();
    }
  }
  return members;
}

/**
 * Notes a command `sandbox` spawned detached (its pid is its process group's id). Returns the function to call when the
 * command settles: it records the processes then left in the group, the only ones `dispose()` may kill.
 */
export function trackLocalSandboxCommandGroup(sandbox: object, pgid: number, program: string, _commandLine?: string): () => void {
  sandboxNeedsTokenScan.add(sandbox);
  const running = runningGroups.get(sandbox) ?? new Set<number>();
  runningGroups.set(sandbox, running.add(pgid));
  let done = false;
  return () => {
    if (done) return;
    done = true;
    running.delete(pgid);
    const stop = stoppedCommands.get(pgid);
    if (stop !== undefined) stop.settled = true;
    if (!groupExists(pgid)) return;
    sandboxNeedsTokenScan.add(sandbox);
    const baseName = commandName(path.basename(program));
    const members = groupMembers(pgid, path.basename(program));
    if (members.length > 0) {
      leftProcesses.set(sandbox, [...(leftProcesses.get(sandbox) ?? []), ...members]);
      trackedGroups.set(sandbox, [
        ...(trackedGroups.get(sandbox) ?? []),
        { pgid, command: baseName, settledAtMs: Date.now() }
      ]);
    }
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Async discovery of live processes carrying `<variable>=<token>` (the sandbox's reap token by default) without blocking the event loop. */
async function tokenMembersAsync(token: string, variable: string = SANDBOX_REAP_TOKEN_ENV): Promise<LeftProcess[]> {
  if (token.length === 0 || process.platform === "win32") return [];
  const needle = `${variable}=${token}`;
  if (process.platform === "linux") {
    let entries: string[];
    try {
      entries = await readdir("/proc");
    } catch {
      return [];
    }
    const candidatePids: string[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid <= 0 || pid === process.pid) continue;
      candidatePids.push(entry);
    }
    const members: LeftProcess[] = [];
    for (let i = 0; i < candidatePids.length; i += PROC_SCAN_BATCH_SIZE) {
      const batch = candidatePids.slice(i, i + PROC_SCAN_BATCH_SIZE);
      const found = await Promise.all(
        batch.map(async (entry): Promise<LeftProcess | undefined> => {
          let envText: string;
          try {
            envText = await readFile(`/proc/${entry}/environ`, "utf8");
          } catch {
            return undefined;
          }
          if (!envText.includes(needle)) return undefined;
          if (!envText.split("\0").includes(needle)) return undefined;
          const stat = await procStatAsync(entry);
          if (stat === undefined || stat.state === "Z") return undefined;
          return { pid: Number(entry), command: commandName(stat.name), startTime: stat.startTime };
        })
      );
      for (const item of found) {
        if (item !== undefined) members.push(item);
      }
      if (i + PROC_SCAN_BATCH_SIZE < candidatePids.length) {
        await yieldEventLoop();
      }
    }
    return members;
  }
  // macOS / BSD: single async `ps eww` call per dispose, only when a background/detached command was started.
  try {
    const { stdout } = await execFileAsync("ps", ["eww", "-ax", "-o", "pid=,lstart=,comm=,command="], {
      encoding: "utf8",
      timeout: 1000
    });
    const matched: LeftProcess[] = [];
    for (const line of stdout.split(/\r?\n/u)) {
      if (!line.includes(needle)) continue;
      const m = line.trim().match(/^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(\S+)\s+(.*)$/u);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      const rest = m[4]!;
      const idx = rest.indexOf(needle);
      if (idx < 0) continue;
      const before = idx > 0 ? rest[idx - 1] : " ";
      const after = idx + needle.length < rest.length ? rest[idx + needle.length] : " ";
      if (before !== " " && before !== "\t") continue;
      if (after !== " " && after !== "\t") continue;
      matched.push({
        pid,
        command: commandName(path.basename(m[3]! || "orphan")),
        startTime: m[2]!.trim()
      });
    }
    return matched;
  } catch {
    return [];
  }
}

/**
 * Cleanly reaps lingering non-service child processes spawned by sandbox commands:
 *   0. A command being stopped (its time limit, an abort) first has the time it was given to clean up.
 *   1. Fast path: when no tracked process group has survivors and no command could have detached a daemon,
 *      returns immediately without scanning `/proc` or spawning `ps`.
 *   2. Otherwise, asynchronously discovers lingering group members and env-tagged `setsid()` daemons,
 *      sends `SIGTERM` (up to a bounded 150ms grace window), then escalates to `SIGKILL` in a bounded
 *      re-scan loop so grandchildren spawned during the `SIGTERM` grace window are also killed.
 */
export async function reapLocalSandboxCommandGroups(sandbox: object): Promise<void> {
  if (shouldPreserveContainerServices()) {
    leftProcesses.delete(sandbox);
    trackedGroups.delete(sandbox);
    sandboxNeedsTokenScan.delete(sandbox);
    return;
  }
  await sandboxStopsOver(sandbox);
  const left = leftProcesses.get(sandbox) ?? [];
  const groups = trackedGroups.get(sandbox) ?? [];
  const needsTokenScan = sandboxNeedsTokenScan.has(sandbox);
  const token = needsTokenScan ? sandboxReapTokens.get(sandbox) : undefined;
  leftProcesses.delete(sandbox);
  trackedGroups.delete(sandbox);
  sandboxNeedsTokenScan.delete(sandbox);
  if (left.length === 0 && groups.length === 0 && token === undefined) return;

  const discoverTargets = async (includeRecorded: boolean): Promise<Map<number, LeftProcess>> => {
    const map = new Map<number, LeftProcess>();
    if (includeRecorded) {
      for (const entry of left) {
        map.set(entry.pid, entry);
      }
    }
    if (process.platform !== "win32") {
      for (const group of groups) {
        if (!groupExists(group.pgid)) continue;
        for (const member of await groupMembersAsync(group.pgid, group.command)) {
          if (!map.has(member.pid)) {
            map.set(member.pid, member);
          }
        }
      }
      if (token !== undefined) {
        for (const member of await tokenMembersAsync(token)) {
          if (!map.has(member.pid)) {
            map.set(member.pid, member);
          }
        }
      }
    }
    return map;
  };

  const targetsByPid = await discoverTargets(true);
  if (targetsByPid.size === 0 && groups.every((g) => !groupExists(g.pgid))) return;

  const signaled = new Map<number, LeftProcess>();
  const reapedByPid = new Map<number, SandboxReapedOrphan>();

  const matchesIdentity = async (entry: LeftProcess): Promise<boolean> => {
    if (entry.pid === 0 || entry.pid === process.pid) return false;
    if (entry.pid < 0) return groupExists(-entry.pid);
    if (entry.startTime !== undefined) {
      if (process.platform === "linux") {
        const stat = await procStatAsync(String(entry.pid));
        return stat !== undefined && stat.state !== "Z" && stat.startTime === entry.startTime;
      }
      const current = await bsdStartTimeAsync(entry.pid);
      return current !== undefined && current === entry.startTime;
    }
    return isPidAlive(entry.pid);
  };

  const recordReaped = (entry: LeftProcess): void => {
    const pid = entry.pid < 0 ? -entry.pid : entry.pid;
    if (!reapedByPid.has(pid)) {
      reapedByPid.set(pid, { pid, command: entry.command });
    }
  };

  for (const entry of targetsByPid.values()) {
    if (!(await matchesIdentity(entry))) continue;
    try {
      process.kill(entry.pid, "SIGTERM");
    } catch {
      continue;
    }
    signaled.set(entry.pid, entry);
    recordReaped(entry);
  }
  // Also signal tracked process groups with SIGTERM so any member spawned between discovery & kill gets SIGTERM.
  if (process.platform !== "win32") {
    for (const group of groups) {
      if (!groupExists(group.pgid)) continue;
      try {
        process.kill(-group.pgid, "SIGTERM");
      } catch {
        // Group already empty.
      }
    }
  }

  const stillAlive = async (entry: LeftProcess): Promise<boolean> => {
    if (!(await matchesIdentity(entry))) return false;
    return entry.pid < 0 ? groupExists(-entry.pid) : isPidAlive(entry.pid);
  };

  if (signaled.size > 0) {
    const deadline = Date.now() + 150;
    while (Date.now() < deadline) {
      let anyAlive = false;
      for (const entry of signaled.values()) {
        if (await stillAlive(entry)) {
          anyAlive = true;
          break;
        }
      }
      if (!anyAlive) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  // Escalation & re-scan loop: catches grandchildren forked during the SIGTERM grace window
  // AND ensures SIGKILL reaches every surviving group member or env-tagged setsid daemon.
  for (let round = 0; round < 5; round += 1) {
    const fresh = await discoverTargets(false);
    let killedAny = false;
    for (const [pid, entry] of fresh) {
      if (!signaled.has(pid)) {
        signaled.set(pid, entry);
      }
    }
    for (const entry of signaled.values()) {
      if (!(await stillAlive(entry))) continue;
      try {
        process.kill(entry.pid, "SIGKILL");
        killedAny = true;
        recordReaped(entry);
      } catch {
        // Already exited between check and signal.
      }
    }
    if (process.platform !== "win32") {
      for (const group of groups) {
        if (!groupExists(group.pgid)) continue;
        try {
          process.kill(-group.pgid, "SIGKILL");
          killedAny = true;
        } catch {
          // Group already gone.
        }
      }
    }
    if (!killedAny && fresh.size === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const reaped = [...reapedByPid.values()];
  if (reaped.length > 0) sandboxReapedOrphans.set(sandbox, [...(sandboxReapedOrphans.get(sandbox) ?? []), ...reaped]);
}

/**
 * Kills (SIGKILL) at once, synchronously, everything this sandbox's commands run or left running, for a process that ends now
 * and has no time for `dispose()` (`holdUntilProcessEnds`). A daemon in a session of its own is found by the sandbox's token.
 */
export function endLocalSandboxCommandsNow(sandbox: object): void {
  const token = sandboxReapTokens.get(sandbox);
  const groups = [...(runningGroups.get(sandbox) ?? []), ...(trackedGroups.get(sandbox) ?? []).map((group) => group.pgid)].filter((pgid) => pgid > 1);
  for (let round = 0; round < 3; round += 1) {
    const pids = [...groups.filter(groupExists).map((pgid) => -pgid), ...(token === undefined ? [] : tokenPids(token))];
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

/** The live processes that carry the sandbox's token, read without waiting. */
function tokenPids(token: string): number[] {
  const needle = `${SANDBOX_REAP_TOKEN_ENV}=${token}`;
  try {
    if (process.platform === "linux") {
      return readdirSync("/proc").filter((entry) => {
        if (!/^\d+$/.test(entry) || Number(entry) === process.pid) return false;
        try {
          return readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(needle) && procStat(entry)?.state !== "Z";
        } catch {
          return false; // ended, or another user's
        }
      }).map(Number);
    }
    if (process.platform === "win32") return [];
    return execFileSync("ps", ["eww", "-ax", "-o", "pid=,command="], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").filter((line) => line.split(/\s+/).includes(needle)).map((line) => Number.parseInt(line.trim(), 10)).filter((pid) => pid > 1 && pid !== process.pid);
  } catch {
    return [];
  }
}

/** The processes `sandbox.dispose()` reaped since the last call (the runtime records each as `shell.orphan_reaped`). */
export function takeSandboxReapedOrphans(sandbox: unknown): readonly SandboxReapedOrphan[] {
  if (sandbox === null || typeof sandbox !== "object") return [];
  const reaped = sandboxReapedOrphans.get(sandbox) ?? [];
  sandboxReapedOrphans.delete(sandbox);
  return reaped;
}

/**
 * The variable naming one command, set when the command's read-only paths are put back after it. Its process group is killed
 * when its first process exits; a process it started in a session of its own (`setsid`) leaves that group but keeps this
 * variable, and {@link endSandboxCommandProcesses} finds it by it. On Linux {@link withSandboxCommandReaper} ends every process
 * the command started, or the run says it could not.
 */
export const SANDBOX_COMMAND_TOKEN_ENV = "_OMEGA_SBX_CMD_ID";

/** A fresh token for one command's {@link SANDBOX_COMMAND_TOKEN_ENV}. */
export function newSandboxCommandToken(): string {
  return randomBytes(12).toString("hex");
}

/** Supervised commands by token: `true` once the supervisor ended by a signal, before it could confirm that everything had ended. */
const supervisedCommands = new Map<string, boolean>();

/**
 * Kills (SIGKILL) every live process carrying this command's token, again until none is left or a bounded number of rounds pass.
 * Resolves `false` when the command ran under {@link SANDBOX_COMMAND_REAPER_SCRIPT} and that supervisor did not confirm that
 * everything the command started had ended (it was killed, or killed itself, first); `true` otherwise.
 */
export async function endSandboxCommandProcesses(token: string): Promise<boolean> {
  const unconfirmed = supervisedCommands.get(token) === true;
  supervisedCommands.delete(token);
  for (let round = 0; round < 5; round += 1) {
    const members = await tokenMembersAsync(token, SANDBOX_COMMAND_TOKEN_ENV);
    if (members.length === 0) break;
    for (const member of members) {
      try {
        process.kill(member.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !unconfirmed;
}

/**
 * Linux: the command run under a small `python3` that is its child subreaper (`PR_SET_CHILD_SUBREAPER`). Whatever a process the
 * command leaves behind does (a session of its own, a cleared environment, a double fork), it is re-parented to this one, which
 * kills every process left once the command has exited, then exits as the command did (`128 + n` for signal n). On SIGTERM (the
 * sandbox's timeout or cancel, sent to the whole group) the command and everything it started keep the sandbox's 1.5 s grace,
 * then what is left is killed.
 *
 * Its first argument is `scope` when the command is the Landlock activator itself (which sets no-new-privs anyway): with Landlock
 * ABI 6+ this process then enters a domain holding only the signal scope, and the command a domain nested in it, so the command
 * cannot signal this process, and `kill(-1, SIGKILL)` from it reaches exactly the processes the command started, all at once, so
 * a fork chain cannot outrun it. It is used only once a process forked outside the domain is seen to be out of its reach.
 * Otherwise the children are killed one by one, and a chain that keeps forking can outlast that; after two seconds this process
 * kills itself, as it does on any error once the command runs. It ends by a signal only then, or when something else killed
 * it: either way the run raises a violation ({@link sandboxCommandSupervision}).
 */
export const SANDBOX_COMMAND_REAPER_SCRIPT = [
  "import ctypes, os, signal, struct, sys, time",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "if libc.prctl(36, 1, 0, 0, 0) != 0:",
  "    sys.stderr.write('omega-sandbox: cannot become the command subreaper\\n')",
  "    sys.exit(126)",
  "me = os.getpid()",
  "def domain():",
  "    attr = struct.pack('<QQQ', 0, 0, 2)",
  "    fd = libc.syscall(444, ctypes.c_char_p(attr), len(attr), 0)",
  "    if fd < 0:",
  "        return False",
  "    try:",
  "        return libc.prctl(38, 1, 0, 0, 0) == 0 and libc.syscall(446, fd, 0) == 0",
  "    finally:",
  "        os.close(fd)",
  "def scoped():",
  "    if sys.argv[1] != 'scope' or libc.syscall(444, 0, 0, 1) < 6:",
  "        return False",
  "    r, w = os.pipe()",
  "    outside = os.fork()",
  "    if outside == 0:",
  "        os.close(w)",
  "        os.read(r, 1)",
  "        os._exit(0)",
  "    os.close(r)",
  "    try:",
  "        if not domain():",
  "            return False",
  "        os.kill(outside, 0)",
  "        return False",
  "    except PermissionError:",
  "        return True",
  "    finally:",
  "        os.close(w)",
  "        os.waitpid(outside, 0)",
  "scope = scoped()",
  "def children():",
  "    found = []",
  "    for entry in os.listdir('/proc'):",
  "        try:",
  "            with open(f'/proc/{entry}/stat') as stat:",
  "                if int(stat.read().rsplit(')', 1)[1].split()[1]) == me:",
  "                    found.append(int(entry))",
  "        except (OSError, ValueError, IndexError):",
  "            pass",
  "    return found",
  "def end():",
  "    deadline = time.monotonic() + 2",
  "    while True:",
  "        for pid in [-1] if scope else children():",
  "            try:",
  "                os.kill(pid, signal.SIGKILL)",
  "            except OSError:",
  "                pass",
  "        try:",
  "            while os.waitpid(-1, os.WNOHANG)[0] > 0:",
  "                pass",
  "        except ChildProcessError:",
  "            return",
  "        if time.monotonic() > deadline:",
  "            os.kill(me, signal.SIGKILL)",
  "        time.sleep(0.01)",
  "def stop(*_):",
  "    end()",
  "    os._exit(143)",
  "signal.signal(signal.SIGALRM, stop)",
  "stopping = []",
  "def grace(*_):",
  "    if not stopping:",
  "        stopping.append(True)",
  "        signal.setitimer(signal.ITIMER_REAL, 1.5)",
  "signal.signal(signal.SIGTERM, grace)",
  "pid = os.fork()",
  "if pid == 0:",
  "    try:",
  "        if scope and not domain():",
  "            os._exit(126)",
  "        os.execvp(sys.argv[2], sys.argv[2:])",
  "    except OSError as error:",
  "        sys.stderr.write(f'{sys.argv[2]}: {error.strerror}\\n')",
  "        os._exit(127)",
  "sys.excepthook = lambda *_: os.kill(me, signal.SIGKILL)",
  "status = os.waitpid(pid, 0)[1]",
  "try:",
  "    while stopping:",
  "        os.waitpid(-1, 0)",
  "except ChildProcessError:",
  "    pass",
  "signal.setitimer(signal.ITIMER_REAL, 0)",
  "end()",
  "sys.exit(128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status))",
].join("\n");

let reaperPython: { readonly path: string | undefined } | undefined;

/**
 * The `python3` that can run {@link SANDBOX_COMMAND_REAPER_SCRIPT}, asked once per process. The python3-minimal of Debian and Ubuntu
 * has no ctypes module: every command would end with its error, so such a host counts as one without `python3`.
 */
function pythonForReaper(): string | undefined {
  if (reaperPython === undefined) {
    const found = linuxPython3Path();
    // Isolated and from `/`, as the script itself. Only a plain "no such module" (exit 1) counts, not a check that was cut off.
    const lacksCtypes =
      found !== undefined &&
      spawnSync(found, [...LINUX_LANDLOCK_PYTHON_FLAGS, "-c", "import ctypes"], {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        stdio: "ignore",
        timeout: 5_000,
      }).status === 1;
    reaperPython = { path: lacksCtypes ? undefined : found };
  }
  return reaperPython.path;
}

/**
 * The command under {@link SANDBOX_COMMAND_REAPER_SCRIPT} when it has a command token (its read-only paths are put back after
 * it) on Linux with a `python3` that has ctypes; otherwise as it is, and the process group and the token are what end its processes.
 */
export function withSandboxCommandReaper<T extends { readonly command: string; readonly args: readonly string[] }>(confined: T, commandToken: string | undefined): T {
  const python = commandToken !== undefined && process.platform === "linux" ? pythonForReaper() : undefined;
  if (python === undefined) return confined;
  const scope = confined.args[2] === "-c" && confined.args[3] === LINUX_LANDLOCK_EXEC_SCRIPT ? "scope" : "-";
  return { ...confined, command: python, args: [...LINUX_LANDLOCK_PYTHON_FLAGS, "-c", SANDBOX_COMMAND_REAPER_SCRIPT, scope, confined.command, ...confined.args] };
}

/**
 * The spawn options for a command {@link withSandboxCommandReaper} wrapped: after SIGTERM the group gets SIGKILL only after 5 s,
 * time for the supervisor's own grace and sweep, and the way the supervisor ended is recorded for
 * {@link endSandboxCommandProcesses}. Nothing for any other command.
 */
export function sandboxCommandSupervision(
  confined: { readonly args: readonly string[] },
  commandToken: string | undefined
): { readonly killGraceMs?: number; readonly onExit?: (signal: NodeJS.Signals | null) => void } {
  if (commandToken === undefined || confined.args[3] !== SANDBOX_COMMAND_REAPER_SCRIPT) return {};
  supervisedCommands.set(commandToken, false);
  return { killGraceMs: 5_000, onExit: (signal) => { if (signal !== null) supervisedCommands.set(commandToken, true); } };
}

/** A command being stopped, as its spawn observer is told: SIGTERM is about to be sent, and SIGKILL follows after `graceMs`. */
export interface SandboxCommandStop {
  readonly graceMs: number;
  /** Resolves once the command's process group is empty, or its time to clean up is over. */
  readonly over: Promise<void>;
  /** Ends what is left of the command now. */
  readonly end: () => void;
}

/** A {@link SandboxCommandStop} as the sandbox keeps it. */
interface StoppedCommand extends SandboxCommandStop {
  /** The command has settled: what it started can still be in its group, and the group's id is free once that is empty. */
  settled: boolean;
}

/** The commands being stopped, by process group. */
const stoppedCommands = new Map<number, StoppedCommand>();
/** The same per sandbox, for its `dispose()`. */
const sandboxStops = new WeakMap<object, Set<Promise<void>>>();

/** Resolves when nothing of `sandbox` is being stopped. If the process ends first, what `dispose()` waits here to end is ended then. */
async function sandboxStopsOver(sandbox: object): Promise<void> {
  const stops = sandboxStops.get(sandbox);
  const token = sandboxReapTokens.get(sandbox);
  if (stops === undefined || stops.size === 0) return;
  const release = token === undefined ? undefined : holdUntilProcessEnds(() => endTokenMembersNow(token));
  try {
    while (stops.size > 0) await Promise.all(stops); // one can begin meanwhile
  } finally {
    release?.();
  }
}

/** Kills (SIGKILL) every process that carries the sandbox's reap token, without the event loop. */
function endTokenMembersNow(token: string): void {
  const needle = `${SANDBOX_REAP_TOKEN_ENV}=${token}`;
  const pids: number[] = [];
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!Number.isInteger(Number(entry))) continue;
      try {
        if (readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(needle)) pids.push(Number(entry));
      } catch {
        // It has ended, or is another user's.
      }
    }
  } else {
    const rows = execFileSync("ps", ["eww", "-ax", "-o", "pid=,command="], { encoding: "utf8", timeout: 1_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    for (const row of rows.split("\n")) if (`${row} `.includes(` ${needle} `)) pids.push(Number.parseInt(row, 10));
  }
  for (const pid of pids) {
    if (!(pid > 1) || pid === process.pid) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** True while a process of the group `pgid` still runs, `except` these. One that has ended and waits for this process to take note does not count. */
function groupRuns(pgid: number, except: ReadonlySet<number> = new Set()): boolean {
  if (!groupExists(pgid)) return false;
  if (process.platform === "linux") return groupMembers(pgid, "").some(({ pid }) => !except.has(pid));
  try {
    const rows = execFileSync("ps", ["-axo", "pgid=,pid=,stat="], { encoding: "utf8", timeout: 500, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    return rows.split("\n").some((row) => {
      const [group, pid, state = ""] = row.trim().split(/\s+/u);
      return Number(group) === pgid && !except.has(Number(pid)) && !state.startsWith("Z");
    });
  } catch {
    return true;
  }
}

/** While the process ends it stops its background jobs without waiting for them (shell-background-jobs.ts). */
let isProcessEnding = false;
export function noteProcessIsEnding(): void {
  isProcessEnding = true;
}

/**
 * Notes that `sandbox` is about to send SIGTERM to a command's process group, which has `graceMs` to end by itself. Until then
 * nothing that ends what a command left behind (`dispose()`, a run's end) touches the group. When the time is over the group is
 * killed, also when the command has settled and left it. A process that ends meanwhile waits for the rest of the time, for
 * nothing could end the group later; one that wants it gone calls `end()` first.
 *
 * No further command of the line begins: a shell that would outlive SIGTERM is held first ({@link holdCommandLine}), and the group is
 * ended as soon as only it is left. A program that is process 1 of its PID namespace and has no handler for SIGTERM does not notice the
 * signal. It keeps its time all the same: it may be in the middle of a change. `args`: what `program` was started with.
 */
export function noteLocalSandboxCommandStop(sandbox: object, pgid: number, program: string, graceMs: number, args: readonly string[] = []): SandboxCommandStop {
  const endsAt = performance.now() + graceMs, { shells, held } = holdCommandLine(pgid, args);
  const isOver = async (): Promise<boolean> => {
    // Until the command settles the sandbox itself sends SIGKILL at that time; a moment more for that to be seen.
    if (!stop.settled) return performance.now() > endsAt + 500;
    return performance.now() >= endsAt || !groupExists(pgid) || (await groupMembersAsync(pgid, program)).length === 0;
  };
  const watch = async (): Promise<void> => {
    do { await new Promise((resolve) => setTimeout(resolve, 25)); holdAgain(shells, pgid); if (held.has(pgid) && (await groupMembersAsync(pgid, program)).every(({ pid }) => held.has(pid))) stop.end(); } while (!(await isOver()));
    // The sandbox's own SIGKILL was for the command, and is gone with it.
    if (!stop.settled || performance.now() < endsAt || !groupExists(pgid)) return;
    const left = groupMembers(pgid, program).map(({ pid, command }) => ({ pid: Math.abs(pid), command }));
    stop.end();
    if (left.length > 0) sandboxReapedOrphans.set(sandbox, [...(sandboxReapedOrphans.get(sandbox) ?? []), ...left]);
  };
  const stop: StoppedCommand = {
    graceMs,
    settled: false,
    over: watch(),
    end: () => {
      if (stoppedCommands.get(pgid) !== stop || pgid <= 1) return; // kill(-1) would reach every process of the user
      // Until it settles the group is this command's; after that, only the processes still in its own session.
      for (const pid of stop.settled ? groupMembers(pgid, program).map((member) => member.pid) : [-pgid]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  };
  stoppedCommands.set(pgid, stop);
  const release = isProcessEnding ? undefined : holdUntilProcessEnds(() => {
    const nap = new Int32Array(new SharedArrayBuffer(4));
    while (performance.now() < endsAt && groupRuns(pgid, held)) Atomics.wait(nap, 0, 0, 25);
    if (groupRuns(pgid)) stop.end();
  });
  const stops = sandboxStops.get(sandbox) ?? new Set<Promise<void>>();
  sandboxStops.set(sandbox, stops.add(stop.over));
  void stop.over.then(() => {
    release?.();
    stops.delete(stop.over);
    if (stoppedCommands.get(pgid) === stop) stoppedCommands.delete(pgid);
  });
  return stop;
}

/** For a process group whose command is being stopped: resolves once the group is empty or its time to clean up is over. */
export function localCommandStopOver(pgid: number): Promise<void> | undefined {
  return stoppedCommands.get(pgid)?.over;
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { holdUntilProcessEnds } from "./harness-os/sandbox/service-process-groups.js";

/** The programs that read a command line and start its commands one after the other. */
const SHELL_NAME = /^(?:ba|da|a|z|k|mk|fi)?sh$/u;
/** SIGTERM in the signal masks of `/proc/<pid>/status`. */
const TERM_BIT = 1n << 14n;
/** `trap '' TERM`, after which a shell and what it starts do not end by SIGTERM. */
const IGNORES_TERM = /\btrap\s+(?:--\s+)?(?:''|"")\s[^;&|\n]*(?:TERM|\b15\b)/u;

/** A shell of a process group, as `/proc` shows it. */
interface GroupShell {
  readonly pid: number;
  readonly parent: number;
  /** Process 1 of a PID namespace inside this one: the kernel drops SIGTERM for it when it has no handler. */
  readonly isFirst: boolean;
  readonly ignoresTerm: boolean;
  readonly catchesTerm: boolean;
  /** The arguments of one that was given its line (`bash -lc <line>`). A copy that the shell makes of itself, for a pipe or `( ... )`, has the same. */
  readonly line: string | undefined;
}

/** The processes of every group, by its leader, as they were at the start of this moment: many commands stopped at once are looked for once. */
let groupsNow: ReadonlyMap<number, readonly number[]> | undefined;
function groupsOfThisMoment(): ReadonlyMap<number, readonly number[]> {
  if (groupsNow !== undefined) return groupsNow;
  const groups = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    const stat = regExpTest(/^\d+$/u, entry) ? procStat(entry) : undefined;
    if (stat === undefined || stat.state === "Z" || stat.session !== stat.pgrp) continue;
    groups.set(stat.pgrp, [...(groups.get(stat.pgrp) ?? []), Number(entry)]);
  }
  groupsNow = groups;
  queueMicrotask(() => { groupsNow = undefined; }); // the commands of one abort are all stopped before it runs
  return groups;
}

function shellsOf(pids: readonly number[]): GroupShell[] {
  return pids.flatMap((pid) => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const field = (name: string): string => new RegExp(`^${name}:\\s*(.*)$`, "mu").exec(status)?.[1] ?? "";
      const has = (mask: string): boolean => (BigInt(`0x${field(mask) || "0"}`) & TERM_BIT) !== 0n;
      const program = path.basename(readlinkSync(`/proc/${pid}/exe`));
      if (!regExpTest(SHELL_NAME, program === "busybox" ? field("Name") : program)) return [];
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const isGivenLine = args.split("\0").slice(1, 4).some((arg) => regExpTest(/^-[a-z]*c[a-z]*$/u, arg));
      const pids = field("NSpid").split(/\s+/u);
      return [{ pid, parent: Number(field("PPid")), isFirst: pids.length > 1 && pids.at(-1) === "1", ignoresTerm: has("SigIgn"), catchesTerm: has("SigCgt"), line: isGivenLine ? args : undefined }];
    } catch {
      return []; // it has ended
    }
  });
}

/**
 * Holds (SIGSTOP) the shells of a command that would go on with the next command of their line after SIGTERM, before it is sent:
 * - One that is process 1 of its PID namespace and has no handler for SIGTERM. Anywhere else the signal ends it.
 * - The one that was given the line, and its copies, where it ignores SIGTERM.
 * SIGSTOP from outside cannot be refused. A shell with a handler of its own runs that. Returns the shells, and beside them in `held`
 * the group's leader when that is the `unshare` in front of such a process 1, which only waits for it.
 */
function holdCommandLine(pgid: number, args: readonly string[]): { readonly shells: ReadonlySet<number>; readonly held: ReadonlySet<number> } {
  const shells = new Set<number>(), held = new Set<number>(), found = { shells, held };
  if (process.platform === "win32" || !(pgid > 1)) return found;
  const hold = (pids: readonly number[]): boolean => {
    const more = pids.filter((pid) => !held.has(pid));
    for (const pid of more) {
      shells.add(pid); held.add(pid);
      try {
        process.kill(pid, "SIGSTOP");
      } catch {
        // It has ended.
      }
    }
    return more.length > 0;
  };
  let isIgnored = process.platform !== "linux";
  const look = (isFirstLook: boolean): number[] => {
    if (process.platform !== "linux") return linesIgnoringTerm(pgid);
    const inGroup = shellsOf(isFirstLook ? groupsOfThisMoment().get(pgid) ?? [] : groupMembers(pgid, "").map(({ pid }) => pid));
    const top = inGroup.find((shell) => shell.line !== undefined && !inGroup.some(({ pid }) => pid === shell.parent));
    isIgnored = inGroup.some((shell) => shell.ignoresTerm);
    return inGroup.flatMap((shell) => {
      const isHeld = shell.isFirst && !shell.catchesTerm && !shell.ignoresTerm || shell.ignoresTerm && shell.line !== undefined && shell.line === top?.line;
      if (isHeld && shell.isFirst && shell.parent === pgid) held.add(pgid); // it only waits, and is not stopped itself
      return isHeld ? [shell.pid] : [];
    });
  };
  if (process.platform !== "linux" && !args.some((arg) => regExpTest(IGNORES_TERM, arg))) return found;
  // A shell that ignores SIGTERM can have made one more copy of itself before it stood still. Any other copy ends by the signal.
  for (let looks = 0; looks < 3 && hold(look(looks === 0)) && isIgnored; looks += 1);
  return found;
}

/** Holds a shell again that something has woken up: a program of the line with SIGCONT, or a computer that shuts down. */
function holdAgain(shells: ReadonlySet<number>, pgid: number): void {
  if (process.platform !== "linux") return;
  for (const pid of shells) {
    const stat = procStat(String(pid));
    if (stat === undefined || stat.pgrp !== pgid || "TtZX".includes(stat.state)) continue;
    try {
      process.kill(pid, "SIGSTOP");
    } catch {
      // It has ended.
    }
  }
}

/** Where no `/proc` tells which signals a program ignores, the line does: the leader of the group, and its copies, which show the same line. */
function linesIgnoringTerm(pgid: number): number[] {
  try {
    const rows = execFileSync("ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8", timeout: 500, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").flatMap((row) => { const found = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(row); return found !== null && Number(found[2]) === pgid ? [{ pid: Number(found[1]), command: found[3]! }] : []; });
    const leader = rows.find(({ pid }) => pid === pgid);
    if (leader === undefined || !regExpTest(SHELL_NAME, path.basename(leader.command.split(/\s/u, 1)[0]!))) return [];
    return rows.filter(({ command }) => command === leader.command).map(({ pid }) => pid);
  } catch {
    return [];
  }
}

// Deleting a folder (remove-tree.ts says how).
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { rm } from "node:fs/promises";

const WINDOWS_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 } as const;
/** `O_PATH`, which Node does not name: a folder can be opened so without the right to read it. */
const PATH_ONLY = 0o10000000;
/** A program that somebody put into PATH must not be asked, and no variable of a command may change what it does. */
const PLAIN = {
  cwd: "/",
  env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  stdio: "ignore" as const,
  timeout: 60_000,
};
/** So long the work goes on before the screen and the keys have their turn. */
const TURN_MS = 15;

const code = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

const isHere = (at: string): boolean => lstatSync(at, { throwIfNoEntry: false }) !== undefined;

/** Whether an open folder can be named here. */
const canName = (): boolean => process.platform === "linux" && existsSync("/proc/self/fd");

const REFUSED = ["EACCES", "EPERM"];

/** One deletion: when it pauses next, the disk it is on, and the first thing that stays. */
interface Work {
  pauses: number;
  device?: number;
  kept?: unknown;
}

/** Makes an open folder one that its owner may read and write; `false` when it belongs to somebody else. */
function opensUp(folder: string): boolean {
  try {
    chmodSync(folder, 0o700);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes `at`, whose folder is an open one, and pauses at each `yield`. `true`: it is gone. `false`: something in it stays, and all
 * the rest is gone. Throws when `at` itself refuses, which its folder may be able to change.
 */
function* removeOpened(at: string | Buffer, work: Work): Generator<undefined, boolean, undefined> {
  if (!lstatSync(at).isDirectory()) {
    unlinkSync(at);
    return true;
  }
  try {
    rmdirSync(at);
    return true;
  } catch (error) {
    // Another disk that is mounted here is busy, and nothing on it is touched.
    if (!["ENOTEMPTY", "EEXIST"].includes(code(error))) throw error;
  }
  const folder = openSync(at, PATH_ONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { dev } = fstatSync(folder);
    work.device ??= dev;
    if (dev !== work.device)
      throw Object.assign(new Error("another disk is mounted there"), { code: "EXDEV" });
    const own = `/proc/self/fd/${folder}`;
    // As bytes: a name need not be text.
    const list = (): Buffer[] => readdirSync(own, { encoding: "buffer" });
    let names: Buffer[],
      tried = false,
      whole = true;
    try {
      names = list();
    } catch (error) {
      tried = true;
      if (!REFUSED.includes(code(error)) || !opensUp(own))
        throw Object.assign(new Error(`${String(code(error))}: a folder cannot be read`), {
          code: "UNREAD",
        });
      names = list();
    }
    for (const name of names) {
      if (performance.now() > work.pauses) {
        yield;
        work.pauses = performance.now() + TURN_MS;
      }
      const place = Buffer.concat([Buffer.from(`${own}/`), name]);
      try {
        whole = (yield* removeOpened(place, work)) && whole;
      } catch (first) {
        let error = first;
        // A folder that nobody may write: go keeps its modules so.
        if (!tried && REFUSED.includes(code(first))) {
          tried = true;
          if (opensUp(own))
            try {
              whole = (yield* removeOpened(place, work)) && whole;
              continue;
            } catch (second) {
              error = second;
            }
        }
        if (code(error) === "ENOENT") continue;
        work.kept ??= error;
        whole = false;
      }
    }
    if (!whole) return false;
  } finally {
    closeSync(folder);
  }
  rmdirSync(at);
  return true;
}

/** `directory`, named by its opened parent. */
function* removeLinux(directory: string): Generator<undefined, void, undefined> {
  const parent = openSync(path.dirname(directory), PATH_ONLY | constants.O_DIRECTORY);
  const work: Work = { pauses: performance.now() + TURN_MS };
  try {
    if (!(yield* removeOpened(`/proc/self/fd/${parent}/${path.basename(directory)}`, work)))
      throw work.kept;
  } catch (error) {
    if (code(error) !== "ENOENT" || isHere(directory)) throw error;
  } finally {
    closeSync(parent);
  }
}

const still = (directory: string): Error =>
  new Error(
    `${directory} could not be deleted whole: something in it cannot be deleted, or still changes`,
  );

/** What is done one after the other until the folder is gone. None of it goes to another disk that is mounted in the folder. */
const STEPS = (at: string): readonly (readonly [string, readonly string[]])[] => {
  if (process.platform !== "darwin") return [["/bin/rm", ["-rf", "--one-file-system", "--", at]]];
  const remove = ["/bin/rm", ["-rfx", "--", at]] as const;
  const open = [
    "-x",
    at,
    "-type",
    "d",
    "!",
    "-perm",
    "-0700",
    "-exec",
    "/bin/chmod",
    "u+rwx",
    "{}",
    "+",
  ];
  return [remove, ["/usr/bin/find", open], remove];
};

/** Deletes `directory`; nothing happens when it is not there. Throws when something of it stays. */
export function removeTreeSync(directory: string): void {
  const at = path.resolve(directory);
  if (!isHere(at)) return;
  if (process.platform === "win32") {
    rmSync(at, WINDOWS_OPTIONS);
    return;
  }
  if (canName()) {
    for (const _ of removeLinux(at));
    return;
  }
  for (const [program, args] of STEPS(at)) {
    spawnSync(program, args, PLAIN);
    if (!isHere(at)) return;
  }
  throw still(at);
}

/** {@link removeTreeSync} with breaks, so that the screen and the keys have their turn. */
export async function removeTree(directory: string): Promise<void> {
  const at = path.resolve(directory);
  if (!isHere(at)) return;
  if (process.platform === "win32") return rm(at, WINDOWS_OPTIONS);
  if (canName()) {
    for (const _ of removeLinux(at)) await new Promise((resolve) => setImmediate(resolve));
    return;
  }
  for (const [program, args] of STEPS(at)) {
    await new Promise<void>((resolve) => execFile(program, args, PLAIN, () => resolve()));
    if (!isHere(at)) return;
  }
  throw still(at);
}

import { readlinkSync } from "node:fs";
import { regExpTest } from "./own-fields.js";
