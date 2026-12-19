/**
 * Kill-tree (W2-05) — find and honestly stop the governed shell children an interrupted turn (or a
 * `/processes` row kill) leaves running.
 *
 * WHY this exists: the sandbox owns each governed command as a POSIX process group or a Windows
 * descendant tree, and the chat turn's abort signal does not reach an in-flight `sandbox.run` — so
 * Esc used to abort the model stream while the spawned `sleep 300`/`pnpm test` kept spending. This
 * module discovers those children from the live process table, terminates their owned trees, verifies
 * after a short grace, and escalates stragglers — returning REAL counts so the interrupt receipt
 * ("killed 2 processes") is true by construction.
 *
 * Shape: the parsing/selection/counting logic is pure (unit-testable on fixture tables); the two
 * effectful edges — reading the process table and sending signals — are injectable via `KillTreeIo`,
 * with thin real defaults (`ps`/PowerShell, `process.kill`/`taskkill`). No engine imports, no network.
 *
 * Attribution: every sandbox child is a direct child of THIS process — detached on POSIX and owned
 * by its Windows taskkill tree. Background lanes' commands must survive an Esc aimed at the ACTIVE
 * turn, so callers pass the active turn's in-flight command lines as `commandHints`; only children
 * whose command line matches a hint are targeted. (`/processes` row kill targets one explicit pid
 * instead, so it needs no hints.)
 */
import { execFileSync } from "node:child_process";

/** One row of the live process table (the subset the kill-tree needs). */
export interface PsProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly ppid: number;
  readonly command: string;
}

/** Injectable effect seams; every field has a real default (ps / process.kill / setTimeout). */
export interface KillTreeIo {
  /** Read the live process table (default: `ps` on POSIX, PowerShell's process table on Windows). */
  readonly listProcessTable?: () => readonly PsProcessRow[];
  /** Send a signal (default `process.kill`); MUST throw for a dead pid so signal-0 aliveness works. */
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** Host platform seam; Windows uses taskkill's descendant-tree operation instead of negative PIDs. */
  readonly platform?: NodeJS.Platform;
  /** Kill a process and its descendants on Windows (default: taskkill /T). */
  readonly killTree?: (pid: number, signal: NodeJS.Signals) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long SIGTERM gets before SIGKILL escalation (default 500ms — Esc should feel immediate). */
  readonly graceMs?: number;
}

/** Honest counts from one sweep: what was targeted, what was actually alive and killed, what resisted. */
export interface KillTreeResult {
  /** Distinct process groups targeted (one per governed child). */
  readonly targetedGroups: number;
  /** Processes (group members) that were ALIVE when SIGTERM landed — SIGKILL guarantees the stragglers. */
  readonly killedProcesses: number;
  /** Groups that survived the grace period and were escalated to SIGKILL. */
  readonly escalatedGroups: number;
}

const DEFAULT_GRACE_MS = 500;

/** Tool names whose in-flight call means a governed shell child may be running. */
const GOVERNED_SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["shell", "terminal_exec", "bash", "run_command", "exec"]);

/**
 * Parse `ps -axo pid=,pgid=,ppid=,command=` output. Pure and forgiving: malformed lines are skipped,
 * the command keeps its internal spaces.
 */
export function parsePsProcessTable(text: string): PsProcessRow[] {
  const rows: PsProcessRow[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match === null) {
      continue;
    }
    rows.push({
      pid: Number.parseInt(match[1]!, 10),
      pgid: Number.parseInt(match[2]!, 10),
      ppid: Number.parseInt(match[3]!, 10),
      command: match[4]!.trim()
    });
  }
  return rows;
}

/** Parse the compact JSON emitted by PowerShell's process table query. */
export function parseWindowsProcessTable(text: string): PsProcessRow[] {
  try {
    const parsed: unknown = JSON.parse(text);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.flatMap((entry): PsProcessRow[] => {
      if (entry === null || typeof entry !== "object") return [];
      const value = entry as { ProcessId?: unknown; ParentProcessId?: unknown; CommandLine?: unknown };
      const pid = typeof value.ProcessId === "number" ? value.ProcessId : Number(value.ProcessId);
      const ppid = typeof value.ParentProcessId === "number" ? value.ParentProcessId : Number(value.ParentProcessId);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) return [];
      const command = typeof value.CommandLine === "string" ? value.CommandLine.trim() : "";
      // Windows has no POSIX pgid. Treat each process as its own leader and let taskkill /T
      // own the descendants when this row is selected.
      return [{ pid, pgid: pid, ppid, command }];
    });
  } catch {
    return [];
  }
}

/** Read the real process table, using parent IDs on Windows so Esc can select the active command. */
export function readProcessTable(): PsProcessRow[] {
  if (process.platform === "win32") {
    try {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"
        ],
        { encoding: "utf8", timeout: 2_000, maxBuffer: 4 * 1024 * 1024 }
      );
      return parseWindowsProcessTable(out);
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync("ps", ["-axo", "pid=,pgid=,ppid=,command="], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024
    });
    return parsePsProcessTable(out);
  } catch {
    return [];
  }
}

/**
 * The command-line hint for a governed shell tool call's spawned child, or undefined for any other
 * tool. `shell {command}` spawns `bash -lc <command>`; `terminal_exec {command,args}` spawns the
 * argv directly — both leave the hint verbatim in the child's ps command line.
 */
export function governedShellCommandHint(toolName: string, args: unknown): string | undefined {
  if (!GOVERNED_SHELL_TOOL_NAMES.has(toolName)) {
    return undefined;
  }
  let obj = args;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return undefined;
    }
  }
  if (typeof obj !== "object" || obj === null) {
    return undefined;
  }
  const command = (obj as { command?: unknown }).command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return undefined;
  }
  const argv = (obj as { args?: unknown }).args;
  const tail = Array.isArray(argv) ? argv.filter((a): a is string => typeof a === "string").join(" ") : "";
  return tail.length > 0 ? `${command} ${tail}` : command;
}

/** Does a child's ps command line correspond to a hint (the two canonical spawn shapes + a long-hint fallback)? */
function commandMatchesHint(childCommand: string, hint: string): boolean {
  if (hint.length === 0) {
    return false;
  }
  return (
    childCommand === hint ||
    childCommand === `bash -lc ${hint}` ||
    childCommand.endsWith(` /c ${hint}`) ||
    childCommand.endsWith(` /c "${hint}"`) ||
    (hint.length >= 8 && childCommand.includes(hint))
  );
}

/**
 * Select the governed shell children of `rootPid`: DIRECT children that lead their OWN process group
 * (the sandbox spawns detached, so each governed command is a group leader; MCP stdio servers and
 * other in-group children are excluded by construction). With non-empty `commandHints`, only children
 * whose command line matches a hint qualify — a background lane's shell child (same spawn shape,
 * different command) survives an Esc aimed at the active turn.
 */
export function selectGovernedShellChildren(
  rows: readonly PsProcessRow[],
  opts: { readonly rootPid: number; readonly commandHints?: readonly string[] }
): PsProcessRow[] {
  const hints = (opts.commandHints ?? []).filter((h) => h.length > 0);
  return rows.filter(
    (row) =>
      row.ppid === opts.rootPid &&
      row.pgid === row.pid &&
      row.pid !== opts.rootPid &&
      (hints.length === 0 || hints.some((hint) => commandMatchesHint(row.command, hint)))
  );
}

/** All pids belonging to the given POSIX groups, or the descendant trees on Windows. */
export function collectProcessGroupMembers(
  rows: readonly PsProcessRow[],
  leaders: readonly number[],
  platform: NodeJS.Platform = process.platform,
): number[] {
  const members = new Set<number>(leaders);
  if (platform === "win32") {
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (members.has(row.ppid) && !members.has(row.pid)) {
          members.add(row.pid);
          changed = true;
        }
      }
    }
    return [...members];
  }
  const leaderSet = new Set(leaders);
  for (const row of rows) {
    if (leaderSet.has(row.pgid)) {
      members.add(row.pid);
    }
  }
  return [...members];
}

function defaultKill(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

function defaultKillTree(pid: number, signal: NodeJS.Signals): void {
  execFileSync("taskkill.exe", ["/PID", String(pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])], {
    stdio: "ignore",
    timeout: 2_000,
  });
}

/**
 * SIGTERM the given process groups, wait the grace period, SIGKILL any group with survivors.
 * `killedProcesses` counts the group members alive when SIGTERM landed — every one of them is
 * either dead by the grace check or covered by the uncatchable SIGKILL, so the count is honest.
 */
export async function killProcessGroups(
  leaders: readonly number[],
  rows: readonly PsProcessRow[],
  io: KillTreeIo = {}
): Promise<KillTreeResult> {
  const platform = io.platform ?? process.platform;
  const kill = io.kill ?? defaultKill;
  const killTree = io.killTree ?? defaultKillTree;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const graceMs = io.graceMs ?? DEFAULT_GRACE_MS;
  const uniqueLeaders = [...new Set(leaders)].filter((pid) => Number.isInteger(pid) && pid > 0);
  const alive = (pid: number): boolean => {
    try {
      kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Signal the whole group, or ask Windows to terminate the owned descendant tree. */
  const signalGroup = (leader: number, signal: NodeJS.Signals): void => {
    if (platform === "win32") {
      try {
        killTree(leader, signal);
      } catch {
        // already exited — the aliveness accounting (not this send) decides the counts.
      }
      return;
    }
    try {
      kill(-leader, signal);
    } catch {
      try {
        kill(leader, signal);
      } catch {
        // already exited — the aliveness accounting (not this send) decides the counts.
      }
    }
  };

  const memberOf = new Map<number, number[]>();
  for (const leader of uniqueLeaders) {
    memberOf.set(leader, collectProcessGroupMembers(rows, [leader], platform));
  }
  const aliveBefore = new Set<number>();
  for (const members of memberOf.values()) {
    for (const pid of members) {
      if (alive(pid)) {
        aliveBefore.add(pid);
      }
    }
  }
  if (aliveBefore.size === 0) {
    return { targetedGroups: uniqueLeaders.length, killedProcesses: 0, escalatedGroups: 0 };
  }

  for (const leader of uniqueLeaders) {
    signalGroup(leader, "SIGTERM");
  }
  await sleep(graceMs);

  const survivors = new Set([...aliveBefore].filter(alive));
  let escalatedGroups = 0;
  if (survivors.size > 0) {
    for (const [leader, members] of memberOf) {
      if (members.some((pid) => survivors.has(pid))) {
        escalatedGroups += 1;
        signalGroup(leader, "SIGKILL");
      }
    }
    for (const pid of survivors) {
      try {
        if (platform === "win32") killTree(pid, "SIGKILL");
        else kill(pid, "SIGKILL");
      } catch {
        // died between the grace check and now — fine.
      }
    }
  }
  return { targetedGroups: uniqueLeaders.length, killedProcesses: aliveBefore.size, escalatedGroups };
}

/**
 * The interrupt-site entry point: discover the governed shell children matching the active turn's
 * in-flight command hints and kill their trees. No hints or no matches ⇒ a zero result with NO
 * signals sent (never guess at targets).
 */
export async function killGovernedShellTree(opts: {
  readonly rootPid: number;
  readonly commandHints: readonly string[];
  readonly io?: KillTreeIo;
}): Promise<KillTreeResult> {
  const io = opts.io ?? {};
  const hints = opts.commandHints.filter((h) => h.length > 0);
  if (hints.length === 0) {
    return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
  }
  const rows = io.listProcessTable !== undefined ? [...io.listProcessTable()] : readProcessTable();
  const targets = selectGovernedShellChildren(rows, { rootPid: opts.rootPid, commandHints: hints });
  if (targets.length === 0) {
    return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
  }
  return killProcessGroups(targets.map((t) => t.pid), rows, io);
}

/** Convenience for the `/processes` snapshot: the live governed shell children (no hint filter). */
export function listGovernedShellChildren(opts: {
  readonly rootPid: number;
  readonly listProcessTable?: () => readonly PsProcessRow[];
}): PsProcessRow[] {
  const rows = opts.listProcessTable !== undefined ? [...opts.listProcessTable()] : readProcessTable();
  return selectGovernedShellChildren(rows, { rootPid: opts.rootPid });
}

/**
 * Compose the interrupt salvage line with the kill-tree's REAL count:
 * `⊘ interrupted — killed 2 processes · kept 1 finished tool result · …`. Zero killed ⇒ unchanged.
 */
export function withKilledProcesses(salvageNote: string, killedProcesses: number): string {
  if (killedProcesses <= 0) {
    return salvageNote;
  }
  const segment = `killed ${killedProcesses} process${killedProcesses === 1 ? "" : "es"}`;
  const prefix = "⊘ interrupted — ";
  return salvageNote.startsWith(prefix)
    ? `${prefix}${segment} · ${salvageNote.slice(prefix.length)}`
    : `${salvageNote} · ${segment}`;
}
