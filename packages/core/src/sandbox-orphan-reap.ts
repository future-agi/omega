/**
 * sandbox-orphan-reap.ts — the processes a local sandbox's commands leave running. A command's shell can exit while a
 * background process it started keeps running (`sleep 300 &`); the call returns, and the process lives on in the
 * command's process group, in the session the detached spawn opened (its id is the command's pid). `LocalSandbox.dispose()`
 * kills what was left in each such group with SIGKILL, and the runtime records each process it killed as a
 * `shell.orphan_reaped` trace event: its pid and its command name, no arguments.
 *
 * When a command settles, the processes then left in its group and session are recorded with their start times;
 * `dispose()` kills only those, each by its pid and only while that pid still has the same start time, so a process that
 * reuses a pid or a group id is left alone. A process one of them starts later is not recorded.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { readdirSync, readFileSync } from "node:fs";

/** Environment variable injected into local sandbox commands so even double-fork `setsid()` daemons can be reaped cleanly. */
export const SANDBOX_REAP_TOKEN_ENV = "_OMEGA_SBX_REAP_ID";

/** Per-sandbox unique reap token used to discover detached/setsid descendants across process groups. */
const sandboxReapTokens = new WeakMap<object, string>();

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

/** `/proc/<pid>/stat` read as { state, pgrp, session, startTime, name }, or undefined. */
function procStat(pid: string): { state: string; pgrp: number; session: number; startTime: string; name: string } | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  // pid (comm) state ppid pgrp session ... starttime (field 22): the name can hold spaces and parentheses, so read from its last ")".
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  return { state: fields[0] ?? "", pgrp: Number(fields[2]), session: Number(fields[3]), startTime: fields[19] ?? "", name: stat.slice(stat.indexOf("(") + 1, close) };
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

/**
 * Notes a command `sandbox` spawned detached (its pid is its process group's id). Returns the function to call when the
 * command settles: it records the processes then left in the group, the only ones `dispose()` may kill.
 */
export function trackLocalSandboxCommandGroup(sandbox: object, pgid: number, program: string): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (!groupExists(pgid)) return;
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

/** Discover any live processes carrying `SANDBOX_REAP_TOKEN_ENV=<token>` (catches double-fork `setsid()` / `setpgid()` escapes). */
function tokenMembers(token: string): LeftProcess[] {
  if (token.length === 0 || process.platform === "win32") return [];
  const needle = `${SANDBOX_REAP_TOKEN_ENV}=${token}`;
  if (process.platform === "linux") {
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      return [];
    }
    const members: LeftProcess[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid <= 0 || pid === process.pid) continue;
      let envText: string;
      try {
        envText = readFileSync(`/proc/${entry}/environ`, "utf8");
      } catch {
        continue;
      }
      if (!envText.split("\0").includes(needle)) continue;
      const stat = procStat(entry);
      if (stat === undefined || stat.state === "Z") continue;
      members.push({ pid, command: commandName(stat.name), startTime: stat.startTime });
    }
    return members;
  }
  // macOS / BSD: `ps eww -ax -o pid=,command=` prints environment variables of same-UID processes.
  try {
    const out = execFileSync("ps", ["eww", "-ax", "-o", "pid=,command="], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const matched: LeftProcess[] = [];
    for (const line of out.split(/\r?\n/u)) {
      if (!line.includes(needle)) continue;
      const m = line.trim().match(/^(\d+)\s+(.+)$/u);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      // Ensure exact token boundary (preceded by whitespace, followed by whitespace or end-of-line)
      const rest = m[2]!;
      const idx = rest.indexOf(needle);
      if (idx < 0) continue;
      const before = idx > 0 ? rest[idx - 1] : " ";
      const after = idx + needle.length < rest.length ? rest[idx + needle.length] : " ";
      if (before !== " " && before !== "\t") continue;
      if (after !== " " && after !== "\t") continue;
      let comm = "";
      try {
        comm = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
          encoding: "utf8",
          timeout: 300,
          stdio: ["ignore", "pipe", "ignore"]
        }).trim();
      } catch {
        comm = rest.split(/\s+/u)[0] ?? "";
      }
      const startTime = bsdStartTime(pid);
      matched.push({
        pid,
        command: commandName(path.basename(comm || "orphan")),
        ...(startTime !== undefined ? { startTime } : {})
      });
    }
    return matched;
  } catch {
    return [];
  }
}

/**
 * Cleanly reaps lingering non-service child processes spawned by sandbox commands:
 *   1. Reaps recorded lingering processes (verified by pid + startTime), any surviving descendants
 *      still in the tracked process group/session, AND any detached double-fork `setsid()` daemons
 *      carrying this sandbox's unique reap token (`_OMEGA_SBX_REAP_ID`).
 *   2. Uses graceful `SIGTERM` first (up to a bounded 150ms grace window), then escalates to
 *      `SIGKILL` in a bounded re-scan loop so grandchildren spawned during the `SIGTERM` grace
 *      window are also discovered and killed with 0 survivors.
 */
export async function reapLocalSandboxCommandGroups(sandbox: object): Promise<void> {
  const left = leftProcesses.get(sandbox) ?? [];
  const groups = trackedGroups.get(sandbox) ?? [];
  const token = sandboxReapTokens.get(sandbox);
  if (left.length === 0 && groups.length === 0 && token === undefined) return;
  leftProcesses.delete(sandbox);
  trackedGroups.delete(sandbox);

  const discoverTargets = (includeRecorded: boolean): Map<number, LeftProcess> => {
    const map = new Map<number, LeftProcess>();
    if (includeRecorded) {
      for (const entry of left) {
        map.set(entry.pid, entry);
      }
    }
    if (process.platform !== "win32") {
      for (const group of groups) {
        if (!groupExists(group.pgid)) continue;
        for (const member of groupMembers(group.pgid, group.command)) {
          if (!map.has(member.pid)) {
            map.set(member.pid, member);
          }
        }
      }
      if (token !== undefined) {
        for (const member of tokenMembers(token)) {
          if (!map.has(member.pid)) {
            map.set(member.pid, member);
          }
        }
      }
    }
    return map;
  };

  const targetsByPid = discoverTargets(true);
  if (targetsByPid.size === 0 && groups.every((g) => !groupExists(g.pgid))) return;

  const signaled = new Map<number, LeftProcess>();
  const reapedByPid = new Map<number, SandboxReapedOrphan>();

  const matchesIdentity = (entry: LeftProcess): boolean => {
    if (entry.pid === 0 || entry.pid === process.pid) return false;
    if (entry.pid < 0) return groupExists(-entry.pid);
    if (entry.startTime !== undefined) {
      if (process.platform === "linux") {
        const stat = procStat(String(entry.pid));
        return stat !== undefined && stat.state !== "Z" && stat.startTime === entry.startTime;
      }
      const current = bsdStartTime(entry.pid);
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
    if (!matchesIdentity(entry)) continue;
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

  // Bounded grace window (max 150ms) before SIGKILL escalation so well-behaved processes release
  // sockets/locks cleanly without delaying headless exit.
  const stillAlive = (entry: LeftProcess): boolean => {
    if (!matchesIdentity(entry)) return false;
    return entry.pid < 0 ? groupExists(-entry.pid) : isPidAlive(entry.pid);
  };

  if (signaled.size > 0) {
    const deadline = Date.now() + 150;
    while (Date.now() < deadline && [...signaled.values()].some(stillAlive)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  // Escalation & re-scan loop: catches grandchildren forked during the SIGTERM grace window
  // AND ensures SIGKILL reaches every surviving group member or env-tagged setsid daemon.
  for (let round = 0; round < 5; round += 1) {
    const fresh = discoverTargets(false);
    let killedAny = false;
    for (const [pid, entry] of fresh) {
      if (!signaled.has(pid)) {
        signaled.set(pid, entry);
      }
    }
    for (const entry of signaled.values()) {
      if (!stillAlive(entry)) continue;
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

/** The processes `sandbox.dispose()` reaped since the last call (the runtime records each as `shell.orphan_reaped`). */
export function takeSandboxReapedOrphans(sandbox: unknown): readonly SandboxReapedOrphan[] {
  if (sandbox === null || typeof sandbox !== "object") return [];
  const reaped = sandboxReapedOrphans.get(sandbox) ?? [];
  sandboxReapedOrphans.delete(sandbox);
  return reaped;
}
