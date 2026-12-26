// biome-ignore-all format: the lines stand as they stood in live-controller.ts
/**
 * The process groups that commands of the full-screen chat leave behind: whose they are, whether they still run,
 * and which of them may be sent a signal.
 */
import { readProcessTable, readProcessTableAsync, type PsProcessRow } from "../kill-tree.js";
import { execFile, execFileSync, spawn } from "../../own-programs.js";
import { readFileSync } from "node:fs";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";

export interface GovernedProcessLifetimeRow extends PsProcessRow {
  readonly lifetime: string | undefined;
  readonly provenance: string | undefined;
}

/** A process group of a command, by its leader. */
export interface GovernedCommandRow extends PsProcessRow {
  /** The leader has ended, and others of its group run on. */
  readonly leaderIsGone?: true;
}

export interface GovernedProcessGroupOwnership {
  readonly lifecycleId: number;
  readonly command: string;
  readonly leaderLifetime: string | undefined;
  readonly provenance: string;
  readonly memberLifetimes: Map<number, string>;
}

/**
 * Host process groups and inherited environment are not an enforcement boundary. A descendant can
 * clear the token, detach, and outlive a bounded observation window, so no host platform may
 * advertise this mechanism as containment.
 */
export type GovernedProcessContainmentMode = "unsupported";

/** Host-local agent command execution needs a retained OS-enforced boundary. */
export type TuiAgentTerminalContainmentMode = "docker-hard-isolation" | "unsupported";

/**
 * Environment provenance and PGID snapshots are cleanup assistance only, never containment.
 * Windows has no corresponding same-user observation path, while POSIX may retain best-effort
 * shutdown cleanup without changing this public security capability.
 */
export function governedProcessContainmentMode(
  _platform: NodeJS.Platform = process.platform
): GovernedProcessContainmentMode {
  return "unsupported";
}

/** Only the constructed network-disabled Docker sandbox is a supported agent command boundary. */
export function tuiAgentTerminalContainmentMode(
  hardIsolationProven: boolean
): TuiAgentTerminalContainmentMode {
  return hardIsolationProven ? "docker-hard-isolation" : "unsupported";
}

function governedProcessObservationAvailable(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

/**
 * Reconcile remembered ownership with one process-table snapshot and return safe group targets.
 * Long-lived observers may retain unreadable groups as discovery evidence, never signal authority.
 * The default remains discard-only for callers keeping just the currently validated target set.
 */
export function reconcileOwnedGovernedProcessGroups(
  rows: readonly GovernedProcessLifetimeRow[],
  ownedGroups: Map<number, GovernedProcessGroupOwnership>,
  ancestorPids: ReadonlySet<number>,
  options: { readonly retainUnobservable?: boolean } = {},
): GovernedCommandRow[] {
  const rowsByGroup = new Map<number, GovernedProcessLifetimeRow[]>();
  for (const row of rows) {
    const members = rowsByGroup.get(row.pgid) ?? [];
    members.push(row);
    rowsByGroup.set(row.pgid, members);
  }

  const targets: GovernedCommandRow[] = [];
  for (const [pgid, ownership] of ownedGroups) {
    const members = rowsByGroup.get(pgid);
    if (members === undefined || members.length === 0) {
      // The whole process group is gone. Forget it now so later PID/PGID reuse cannot inherit ownership from a command that belonged to an earlier process lifetime.
      ownedGroups.delete(pgid);
      continue;
    }

    if (members.some((row) => (
      ancestorPids.has(row.pid) ||
      (Object.hasOwn(row, "provenance") && row.provenance !== undefined && row.provenance !== ownership.provenance)
    ))) {
      ownedGroups.delete(pgid);
      continue;
    }

    for (const member of members) {
      const priorLifetime = ownership.memberLifetimes.get(member.pid);
      if (priorLifetime !== undefined && member.lifetime !== undefined && priorLifetime !== member.lifetime) {
        ownedGroups.delete(pgid);
        break;
      }
    }
    if (!ownedGroups.has(pgid)) {
      continue;
    }

    const leader = members.find((row) => row.pid === pgid);
    if (leader?.lifetime !== undefined && (
      ownership.leaderLifetime === undefined ||
      leader.lifetime !== ownership.leaderLifetime
    )) {
      ownedGroups.delete(pgid);
      continue;
    }
    if (members.some((row) => row.lifetime === undefined || (Object.hasOwn(row, "provenance") ? row.provenance : undefined) === undefined)) {
      // A failed identity read cannot prove exit or authorize a signal. Keep only the prior
      // identities so another observation can resolve a relay-to-new-member hand-off. Check
      // positive contradictions above even if a DIFFERENT member's metadata is unreadable.
      if (!options.retainUnobservable) {
        ownedGroups.delete(pgid);
      }
      continue;
    }
    if (leader !== undefined) {
      for (const member of members) {
        ownership.memberLifetimes.set(member.pid, member.lifetime!);
      }
      targets.push(leader);
      continue;
    }

    // A short-lived leader can be gone before the first snapshot. The unguessable lifecycle token plus every surviving member's lifetime is the retained identity in that case.
    for (const member of members) {
      ownership.memberLifetimes.set(member.pid, member.lifetime!);
    }
    targets.push({ pid: pgid, pgid, ppid: members[0]!.ppid, command: ownership.command, leaderIsGone: true });
  }
  return targets;
}

/**
 * A snapshot can prove that a process is absent only when it read this controller's own row with
 * its launch lifetime. A failed Linux `ps` yields no rows, and a failed darwin metadata read leaves
 * every lifetime undefined; neither is evidence that anything exited.
 */
export function governedSnapshotObservedController(
  rows: readonly GovernedProcessLifetimeRow[],
  controllerPid: number = process.pid
): boolean {
  return rows.some((row) => row.pid === controllerPid && row.lifetime !== undefined);
}

/** What one snapshot proves about a settled command's descendants. */
export type GovernedCommandSurvivorEvidence = "unobservable" | "alive" | "exited";

/**
 * Decide whether a settled command may still have descendants. Pass the snapshot after capture and
 * BEFORE reconciliation. Only positive evidence of exit retires a command. A row carrying its
 * provenance is alive. So is a remembered descendant whose pid still has the same, or an unreadable,
 * launch lifetime. An owned group's new member with unreadable provenance or lifetime also keeps
 * discovery alive, unless a readable lifetime disproves its remembered identity. This is retention
 * evidence only: reconciliation still requires every member's full identity before signaling.
 */
export function governedCommandSurvivorEvidence(options: {
  readonly rows: readonly GovernedProcessLifetimeRow[];
  readonly controllerPid: number;
  readonly lifecycleId: number;
  readonly provenance: string;
  readonly ownedGroups: ReadonlyMap<number, GovernedProcessGroupOwnership>;
  readonly knownDescendants: ReadonlyMap<number, string>;
}): GovernedCommandSurvivorEvidence {
  if (!governedSnapshotObservedController(options.rows, options.controllerPid)) {
    return "unobservable";
  }
  const rememberedLifetimes: ReadonlyMap<number, string>[] = [options.knownDescendants];
  for (const group of options.ownedGroups.values()) {
    if (group.lifecycleId === options.lifecycleId) {
      rememberedLifetimes.push(group.memberLifetimes);
    }
  }
  for (const row of options.rows) {
    if (Object.hasOwn(options, "provenance") && row.provenance === options.provenance) {
      return "alive";
    }
    const group = options.ownedGroups.get(row.pgid);
    if (group?.lifecycleId === options.lifecycleId && (
      row.lifetime === undefined ||
      (row.provenance === undefined &&
        (row.pid !== row.pgid || row.lifetime === group.leaderLifetime) &&
        rememberedLifetimes.every((remembered) => (
          !remembered.has(row.pid) || remembered.get(row.pid) === row.lifetime
        )))
    )) {
      return "alive";
    }
    for (const remembered of rememberedLifetimes) {
      const lifetime = remembered.get(row.pid);
      if (lifetime !== undefined && (row.lifetime === undefined || row.lifetime === lifetime)) {
        return "alive";
      }
    }
  }
  return "exited";
}

/**
 * Authorize one group from a NEW snapshot and signal it without an await between the two actions.
 * The caller may only use an earlier snapshot to decide which numeric PGID is worth rechecking;
 * that earlier snapshot is never authorization to signal.
 */
export function signalRevalidatedOwnedGovernedProcessGroup(options: {
  readonly pgid: number;
  readonly signal: NodeJS.Signals;
  readonly ownedGroups: Map<number, GovernedProcessGroupOwnership>;
  readonly readSnapshot: () => readonly GovernedProcessLifetimeRow[];
  readonly controllerAncestorPids: (rows: readonly PsProcessRow[]) => ReadonlySet<number>;
  readonly sendSignal: (pid: number, signal: NodeJS.Signals) => void;
}): PsProcessRow | undefined {
  const snapshot = options.readSnapshot();
  const target = reconcileOwnedGovernedProcessGroups(
    snapshot.filter((row) => options.ownedGroups.has(row.pgid)),
    options.ownedGroups,
    options.controllerAncestorPids(snapshot),
    { retainUnobservable: true },
  ).find((candidate) => candidate.pgid === options.pgid);
  if (target === undefined) {
    return undefined;
  }
  try {
    options.sendSignal(-target.pgid, options.signal);
  } catch {
    // The fully revalidated group exited between the final identity check and the signal syscall.
  }
  return target;
}

/**
 * Stands for a process that has ended and that nobody has collected yet. In a container without an init that is what a daemon's parent
 * leaves for good. It runs nothing and its mark cannot be read, so a snapshot leaves it out, or its whole group would count as unknown.
 */
const ENDED_PROCESS = "ended";
/** The launch lifetime from `/proc/<pid>/stat`, or {@link ENDED_PROCESS}. */
export function lifetimeFromLinuxStat(stat: string): string | undefined {
  const close = stat.lastIndexOf(")");
  const fields = close >= 0 ? stat.slice(close + 1).trim().split(/\s+/u) : [];
  if (fields[0] === "Z" || fields[0] === "X") return ENDED_PROCESS;
  const startTicks = fields[19]; // proc(5): field 22, with field 3 at index 0 here.
  return startTicks !== undefined ? `linux:${startTicks}` : undefined;
}

function processLifetimeToken(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  if (process.platform === "linux") {
    try {
      return lifetimeFromLinuxStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32") {
    return undefined;
  }
  try {
    const started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1_000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return started.length > 0 ? `ps:${started}` : undefined;
  } catch {
    return undefined;
  }
}

const GOVERNED_PROCESS_PROVENANCE_ENV = "OMEGA_TUI_GOVERNED_PROCESS";
const GOVERNED_PROCESS_SIGTERM_GRACE_MS = 500;
const GOVERNED_PROCESS_POST_EXIT_OBSERVATION_MS = 500;
// Settled commands that still have descendants share ONE observation timer. Every observation that
// finds a survivor waits 1.5x longer than the previous one, up to the cap: after a settlement the
// gaps are 500, 750, 1125, 1688, 2532, 3798 ms, ... 30 s. The whole controller then reads the
// table at most once per 30 s however many survivors live, and a new settlement pulls the next
// observation back to 500 ms (never later). A survivor's command is retired by the first
// observation after its last descendant exits.
const GOVERNED_PROCESS_SURVIVOR_OBSERVATION_GROWTH = 1.5;
const GOVERNED_PROCESS_SURVIVOR_OBSERVATION_MAX_MS = 30_000;
// An unreadable table is NEVER exit evidence, however often it fails. After eight failures, replace
// the full baseline with constant-size birth ceilings, but retain provenance and known identities
// until an observable snapshot proves exit. The shared timer still backs off to one read per 30 s.
const GOVERNED_PROCESS_UNOBSERVABLE_COMPACTION_OBSERVATIONS = 8;
const DEFAULT_GOVERNED_COMMAND_SHUTDOWN_DEADLINE_MS = 5_000;
/** The run-command field under which a sandbox tells what it started and when that is over (core's sandbox.ts reads it under the same key). */
const SANDBOX_SPAWN_OBSERVER: unique symbol = Symbol.for("omega.sandbox.spawn-observer");
interface SandboxSpawn { readonly pid?: number; readonly containerId?: string; readonly exited?: true; /** It is being stopped: resolves when its group is empty or its time to clean up is over. */ readonly stopping?: { readonly over: Promise<void> } } /** How long the local sandbox gives a command between SIGTERM and SIGKILL, and how long the closing chat then waits at most. */ const COMMAND_STOP_GRACE_MS = 1_500, COMMAND_STOP_EXIT_LIMIT_MS = 3_000;
type SandboxSpawnObserver = (spawn: SandboxSpawn) => void;
/** How often a stop looks for what a command left behind while the process table cannot be read; each look then takes up to four seconds. */
const STOPPED_COMMAND_LOOKS = 10;

interface ProcessLifetimeAndProvenance {
  readonly lifetime: string | undefined;
  readonly provenance: string | undefined;
}

function provenanceFromProcessText(text: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${GOVERNED_PROCESS_PROVENANCE_ENV}=([^\\s]+)(?=\\s|$)`, "u")
    .exec(text);
  return match?.[1];
}

function darwinProcessMetadata(): ReadonlyMap<number, ProcessLifetimeAndProvenance> {
  const metadata = new Map<number, ProcessLifetimeAndProvenance>();
  try {
    // One same-user table read supplies both launch lifetime and the inherited provenance token.
    // Keeping `command` last is required for Darwin ps to append the environment with `-E`.
    const output = execFileSync("ps", ["-Eww", "-x", "-o", "pid=,lstart=,command="], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of output.split("\n")) {
      const match = /^\s*(\d+)\s+(.{24})\s+(.+)$/u.exec(line);
      if (match === null) {
        continue;
      }
      metadata.set(Number.parseInt(match[1]!, 10), {
        lifetime: `ps:${match[2]!.trim()}`,
        provenance: provenanceFromProcessText(match[3]!),
      });
    }
  } catch {
    // An incomplete snapshot cannot authorize a process-group signal.
  }
  return metadata;
}

function processProvenanceToken(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  if (process.platform === "linux") {
    try {
      const prefix = `${GOVERNED_PROCESS_PROVENANCE_ENV}=`;
      return readFileSync(`/proc/${pid}/environ`, "utf8")
        .split("\0")
        .find((entry) => entry.startsWith(prefix))
        ?.slice(prefix.length);
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32") {
    return undefined;
  }
  try {
    const processWithEnvironment = execFileSync("ps", ["-Eww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 1_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = new RegExp(`(?:^|\\s)${GOVERNED_PROCESS_PROVENANCE_ENV}=([^\\s]+)(?:\\s|$)`, "u")
      .exec(processWithEnvironment);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function governedProcessSnapshot(
  rows?: readonly PsProcessRow[]
): GovernedProcessLifetimeRow[] {
  if (!governedProcessObservationAvailable()) {
    return [];
  }
  const processRows = rows ?? readProcessTable();
  const darwinMetadata = process.platform === "darwin" ? darwinProcessMetadata() : undefined;
  return processRows.flatMap((row) => {
    const metadata = darwinMetadata?.get(row.pid);
    const lifetime = darwinMetadata === undefined ? processLifetimeToken(row.pid) : metadata?.lifetime;
    return lifetime === ENDED_PROCESS ? [] : [{
      ...row,
      lifetime,
      provenance: darwinMetadata === undefined ? processProvenanceToken(row.pid) : metadata?.provenance,
    }];
  });
}

function execFileOutput(
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly maxBuffer: number }
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], {
      ...options,
      encoding: "utf8",
    }, (error, stdout) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

async function darwinProcessMetadataAsync(): Promise<ReadonlyMap<number, ProcessLifetimeAndProvenance>> {
  const metadata = new Map<number, ProcessLifetimeAndProvenance>();
  try {
    // One same-user table read supplies both launch lifetime and inherited provenance, without
    // synchronously stopping Ink while a large host process table is being assembled.
    const output = await execFileOutput("ps", ["-Eww", "-x", "-o", "pid=,lstart=,command="], {
      timeout: 2_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    for (const line of output.split("\n")) {
      const match = /^\s*(\d+)\s+(.{24})\s+(.+)$/u.exec(line);
      if (match === null) {
        continue;
      }
      metadata.set(Number.parseInt(match[1]!, 10), {
        lifetime: `ps:${match[2]!.trim()}`,
        provenance: provenanceFromProcessText(match[3]!),
      });
    }
  } catch {
    // An incomplete snapshot cannot authorize a process-group signal.
  }
  return metadata;
}

/** How many processes one turn of the event loop reads. */
const GOVERNED_PROCESS_ROWS_PER_TURN = 32;

async function governedProcessSnapshotAsync(
  rows?: readonly PsProcessRow[]
): Promise<GovernedProcessLifetimeRow[]> {
  if (!governedProcessObservationAvailable()) {
    return [];
  }
  const processRows = rows ?? await readProcessTableAsync();
  const darwinMetadata = process.platform === "darwin" ? await darwinProcessMetadataAsync() : undefined;
  // Two reads in /proc take microseconds. One promise for each read costs far more than the read itself, so the rows
  // are read in short runs, and the event loop gets its turn after each run.
  const readsProc = process.platform === "linux"; // Elsewhere the two token functions start a program for each row.
  const snapshot: GovernedProcessLifetimeRow[] = [];
  for (const row of processRows) {
    if (snapshot.length > 0 && snapshot.length % GOVERNED_PROCESS_ROWS_PER_TURN === 0) {
      await nextEventLoopTurn();
    }
    const metadata = darwinMetadata?.get(row.pid);
    const lifetime = readsProc ? processLifetimeToken(row.pid) : metadata?.lifetime;
    if (lifetime === ENDED_PROCESS) continue;
    snapshot.push({
      ...row,
      lifetime,
      provenance: readsProc ? processProvenanceToken(row.pid) : metadata?.provenance,
    });
  }
  return snapshot;
}

export {
  governedProcessObservationAvailable, GOVERNED_PROCESS_PROVENANCE_ENV, GOVERNED_PROCESS_SIGTERM_GRACE_MS, GOVERNED_PROCESS_POST_EXIT_OBSERVATION_MS,
  GOVERNED_PROCESS_SURVIVOR_OBSERVATION_GROWTH, GOVERNED_PROCESS_SURVIVOR_OBSERVATION_MAX_MS, GOVERNED_PROCESS_UNOBSERVABLE_COMPACTION_OBSERVATIONS,
  DEFAULT_GOVERNED_COMMAND_SHUTDOWN_DEADLINE_MS, SANDBOX_SPAWN_OBSERVER, type SandboxSpawn, COMMAND_STOP_GRACE_MS, COMMAND_STOP_EXIT_LIMIT_MS,
  type SandboxSpawnObserver, STOPPED_COMMAND_LOOKS, governedProcessSnapshot, governedProcessSnapshotAsync,
};
