// Who wrote a record under a harness root, and is that writer still running?
//
// The root lock (`root-lock.ts`) and the agent-workspace ledger (`sdk/workspace-ledger.ts`) both
// name the OS process that wrote them. A pid alone is not an identity: a container restarts its
// entrypoint with the same pid (often 1) on every restart, and an exited process's pid is reused.
// So each record also carries the instance id of the module copy that wrote it (random per load)
// and, on Linux, the process start time read from /proc (boot id and start ticks). A record whose
// pid is this process's pid but whose instance id is not ours was written by an earlier
// incarnation, unless /proc proves it is this very process (another module copy or worker thread).

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

/** The writer a lock or ledger entry names. */
export interface ProcessOwnerRecord {
  readonly pid: number;
  /** Absent in ledger entries from older versions, which are read as written on this host. */
  readonly hostname?: string;
  /** Random id of the module copy that wrote the record. Absent in records from older versions. */
  readonly instanceId?: string;
  /** Linux only: `<boot id>:<start ticks>` of the writing process. */
  readonly processStart?: string;
}

/** This module copy's instance id. A restarted process gets a new one even when its pid is the same. */
export const PROCESS_INSTANCE_ID = randomBytes(8).toString("hex");

/** Ports for tests: this process's identity, the liveness probe and the start-time probe. */
export interface ProcessOwnerProbe {
  readonly pid?: number;
  readonly hostname?: string;
  readonly instanceId?: string;
  readonly isAlive?: (pid: number) => boolean;
  /** Start identity of a running pid, or `undefined` when it cannot be read. */
  readonly processStart?: (pid: number) => string | undefined;
}

/**
 * Where a record's writer is now:
 * - `this-instance`: written by this module copy in this process;
 * - `other-host`: written on another host, so it cannot be probed from here;
 * - `previous-incarnation`: this pid, but an earlier process that had it (a restart);
 * - `live`: a running process on this host (another process, or another module copy of this one);
 * - `gone`: its pid is dead, or now belongs to a process that started later.
 */
export type ProcessOwnerState = "this-instance" | "other-host" | "previous-incarnation" | "live" | "gone";

/** The record this process writes. */
export function currentProcessOwner(probe: ProcessOwnerProbe = {}): ProcessOwnerRecord & { readonly hostname: string } {
  const pid = probe.pid ?? process.pid;
  const start = (probe.processStart ?? readProcessStart)(pid);
  return {
    pid,
    hostname: probe.hostname ?? hostname(),
    instanceId: probe.instanceId ?? PROCESS_INSTANCE_ID,
    ...(start !== undefined ? { processStart: start } : {})
  };
}

/** Classify the writer of `record` as seen from this process. A record without a host is local. */
export function classifyProcessOwner(record: ProcessOwnerRecord, probe: ProcessOwnerProbe = {}): ProcessOwnerState {
  const self = currentProcessOwner(probe);
  if (record.hostname !== undefined && record.hostname !== self.hostname) return "other-host";
  if (record.pid === self.pid) {
    if (record.instanceId !== undefined && record.instanceId === self.instanceId) return "this-instance";
    // Same pid, another instance: this very process only when /proc proves the same start.
    const sameStart = record.processStart !== undefined && record.processStart === self.processStart;
    return sameStart ? "live" : "previous-incarnation";
  }
  if (!(probe.isAlive ?? processIsAlive)(record.pid)) return "gone";
  if (record.processStart !== undefined) {
    const now = (probe.processStart ?? readProcessStart)(record.pid);
    if (now !== undefined && now !== record.processStart) return "gone"; // the pid was reused
  }
  return "live";
}

/** Parse the owner fields of a JSON record; `undefined` when it names no usable pid. */
export function parseProcessOwner(value: unknown): ProcessOwnerRecord | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Partial<Record<keyof ProcessOwnerRecord, unknown>>;
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid)) return undefined;
  return {
    pid: record.pid,
    ...(typeof record.hostname === "string" ? { hostname: record.hostname } : {}),
    ...(typeof record.instanceId === "string" ? { instanceId: record.instanceId } : {}),
    ...(typeof record.processStart === "string" ? { processStart: record.processStart } : {})
  };
}

/** `process.kill(pid, 0)` probes without signalling: ESRCH = gone, EPERM = alive under another user. */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

let bootId: string | null | undefined;

/** Linux: `<boot id>:<start ticks>` from /proc; `undefined` elsewhere or when unreadable. */
export function readProcessStart(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    if (bootId === undefined) {
      try {
        bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      } catch {
        bootId = null;
      }
    }
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 2 (the command) is parenthesised and may hold spaces; field 22 (start time) is the
    // 20th field after its closing parenthesis.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = fields[19];
    if (ticks === undefined || !/^\d+$/u.test(ticks)) return undefined;
    return `${bootId ?? "unknown-boot"}:${ticks}`;
  } catch {
    return undefined;
  }
}
