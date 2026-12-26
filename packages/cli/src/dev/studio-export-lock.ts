import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  readlinkSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

interface ProcessDomain {
  readonly platform: NodeJS.Platform;
  readonly machineId: string | null;
  readonly machineIdSource: "linux-machine-id" | "darwin-platform-uuid" | "hostname" | null;
  readonly pidNamespace: string | null;
  // Allows a boot-bound upgrade from an older hostname-only record to a qualified source.
  readonly hostname?: string | null;
}
interface Owner {
  readonly version: 1;
  readonly nonce: string;
  readonly pid: number;
  readonly bootId: string | null;
  readonly startIdentity: string; readonly linuxProcfsPidBound?: boolean;
  readonly createdAt: number;
  // Absent in older records. They remain readable, but never supply local death evidence.
  readonly domain?: ProcessDomain;
}

/**
 * A published lock is ALWAYS a nonempty directory with one immutable, unique owner record.
 * Prepare it privately, then rename it into place. The kernel refuses to replace a nonempty
 * directory, so this is not the unsafe file-rename-over-stale-lock algorithm.
 *
 * Reclaim/release unlinks ONLY the observed generation's unique child, then rmdir (not recursive
 * removal). If another contender has already published, its different child cannot be unlinked
 * and rmdir cannot remove its nonempty directory. A crash before publication strands only an
 * unreferenced staging directory; a crash after removing the child leaves an empty, unlocked slot.
 * No age/TTL proves death. An unreadable, unidentified or live owner always refuses.
 */
export function acquireStudioExportLock(lock: string): () => void {
  const nonce = randomUUID();
  const entry = `owner-${nonce}.json`;
  const temporary = path.join(path.dirname(lock), `.${path.basename(lock)}-${nonce}.pending`);
  const bootId = currentBootId();
  const domain = currentProcessDomain(); const linuxProcfsPidBound = process.platform === "linux" && linuxProcfsMatchesProcessPid();
  const owner: Owner = { version: 1, nonce, pid: process.pid, bootId, domain, ...(process.platform === "linux" ? { linuxProcfsPidBound } : {}),
    startIdentity: (process.platform !== "linux" || linuxProcfsPidBound ? processStartIdentity(process.pid) : null) ?? `instance:${randomUUID()}`, createdAt: Date.now() };
  mkdirSync(temporary, { mode: 0o700 });
  let identity: { readonly dev: bigint; readonly ino: bigint } | undefined;
  try {
    identity = lstatSync(temporary, { bigint: true });
    const preparedIdentity = identity;
    chmodSync(temporary, 0o700);
    const fd = openSync(path.join(temporary, entry), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { fchmodSync(fd, 0o600); writeFileSync(fd, JSON.stringify(owner), "utf8"); fsyncSync(fd); }
    finally { closeSync(fd); }
    for (let attempt = 0; attempt < 16; attempt++) {
      try {
        // Atomic missing/empty-directory replacement; NEVER replaces a populated lock.
        renameSync(temporary, lock);
        let released = false;
        return () => { if (!released) { removeGeneration(lock, entry, preparedIdentity); released = true; } };
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM", "EACCES"].includes(errno(error))) throw error;
        if (!reclaimDeadOwner(lock, owner)) throw locked(lock);
      }
    }
    throw locked(lock);
  } finally {
    removeGeneration(temporary, entry, identity);
  }
}

function locked(lock: string): Error & { code: string } {
  return Object.assign(new Error(exportLockRefusal(lock)), { code: "EEXIST" });
}
function errno(error: unknown): string { const code = error !== null && typeof error === "object" ? ownField(error, "code") : undefined; return typeof code === "string" ? code : ""; }

function removeGeneration(directory: string, entry: string, expected?: { readonly dev: bigint; readonly ino: bigint }): boolean {
  const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (current === undefined || !current.isDirectory() || current.isSymbolicLink() ||
    (expected !== undefined && (current.dev !== expected.dev || current.ino !== expected.ino))) return false;
  // Directory identity plus the unique owner child bind both failure cleanup and release.
  // Never recursively remove a sidecar or unlink a later generation's record.
  let removed = true; try { unlinkSync(path.join(directory, entry)); }
  catch (error) { if (errno(error) !== "ENOENT") throw error; removed = false; }
  try { rmdirSync(directory); }
  catch (error) {
    // Someone may have installed a NEW nonempty generation after we removed ours.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errno(error))) throw error;
  } return removed;
}

function reclaimDeadOwner(lock: string, current: Owner): boolean {
  try {
    const info = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (info === undefined) return true;
    if (info.isFile()) throw new LegacyStudioExportLockError(lock); if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const entries = readdirSync(lock);
    if (entries.length === 0) {
      // No critical section owns an empty published directory. rmdir also supports platforms
      // where rename cannot replace even an empty destination; a newly populated lock survives.
      try { rmdirSync(lock); }
      catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errno(error))) return false; }
      return true;
    }
    const entry = entries[0]!;
    if (entries.length !== 1 || !regExpTest(/^owner-[a-f0-9-]{36}\.json$/, entry)) return false;
    const fd = openSync(path.join(lock, entry), constants.O_RDONLY | constants.O_NOFOLLOW);
    let owner: Owner | undefined;
    try {
      const record = fstatSync(fd);
      if (!record.isFile() || record.size > 4096) return false;
      owner = parseOwner(readFileSync(fd, "utf8"), entry);
    } finally { closeSync(fd); }
    // Neither ESRCH nor a different start time in OUR namespace says anything about a
    // foreign publisher. Establish the machine/source/platform/namespace before ANY probe.
    if (owner === undefined || !qualifiedSameBootDomain(owner, current) || !sameProcessDomain(owner, current)) return false;
    const comparableBoots = stableBootKind(current.bootId) !== null && stableBootKind(current.bootId) === stableBootKind(owner.bootId);
    // Even qualified cross-boot owners now need explicit generation confirmation.
    // The additional gate above requires qualified machine identity AND the same stable boot.
    // Hostname fallbacks and legacy/invalid machine ids cannot authorize any local PID probe.
    {
      try {
        if (!comparableBoots && !comparableStartIdentity(owner.startIdentity, current.startIdentity)) return false;
        try { process.kill(owner.pid, 0); } catch (error) { if (errno(error) !== "EPERM") throw error; /* The PID is in use. */ }
        // A reused PID is not the owner. Compare only the same OS-derived start-identity kind;
        // Linux numeric procfs start ticks cannot prove death; only same-domain kill ESRCH above can.
        if (process.platform === "linux") return false; const started = processStartIdentity(owner.pid);
        if (!comparableStartIdentity(owner.startIdentity, started) || started === owner.startIdentity) return false;
      } catch (error) { if (errno(error) !== "ESRCH") return false; }
    }
    // Never unlink the lock path or rename it away: only this dead generation's child.
    removeGeneration(lock, entry, info);
    return true;
  } catch (error) {
    // A concurrent reclaimer won. Retry publication, which atomically respects its new lock.
    if (error instanceof LegacyStudioExportLockError) throw error; if (errno(error) === "ENOENT") return true;
    return false;
  }
}

function parseOwner(raw: string, entry: string): Owner | undefined {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (value === null || typeof value !== "object") return undefined;
  const owner = normalizedOwnerRecord(value);
  if (owner.version !== 1 || typeof owner.nonce !== "string" || entry !== `owner-${owner.nonce}.json` ||
    typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
    (owner.bootId !== null && (typeof owner.bootId !== "string" || !regExpTest(/^(?:linux:[a-f0-9-]{36}|darwin-bootsessionuuid:[a-f0-9-]{36}|darwin:\d+:\d+)$/, owner.bootId))) ||
    typeof owner.startIdentity !== "string" || owner.startIdentity.length === 0 ||
    typeof owner.createdAt !== "number" || !Number.isFinite(owner.createdAt) || owner.createdAt <= 0) return undefined;
  return owner as Owner;
}

function currentProcessDomain(): ProcessDomain {
  let machineId: string | null = null;
  let machineIdSource: ProcessDomain["machineIdSource"] = null;
  if (process.platform === "linux") {
    try {
      const id = validLinuxMachineId(readFileSync("/etc/machine-id", "utf8"));
      if (id !== null) { machineId = id; machineIdSource = "linux-machine-id"; }
    } catch { /* Containers without a readable machine-id use the explicitly recorded fallback. */ }
  }
  if (process.platform === "darwin") {
    try {
      // Preserve verified same-machine reboot/start-identity recovery without granting that
      // authority to hostname collisions. IOPlatformUUID is separate from the boot session.
      const output = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8", timeout: 1000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "ignore"]
      });
      const id = regExpExec(/"IOPlatformUUID"\s*=\s*"([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})"/i, output)?.[1]?.toLowerCase();
      if (id !== undefined && regExpTest(/[1-9a-f]/, id)) { machineId = id; machineIdSource = "darwin-platform-uuid"; }
    } catch { /* Unavailable qualified identity uses the boot-bound hostname fallback below. */ }
  }
  let host: string | null = null;
  try { host = hostname().trim() || null; } catch { /* Unknown hostname never proves identity. */ }
  if (machineId === null && host !== null) { machineId = host; machineIdSource = "hostname"; }
  let pidNamespace: string | null = null;
  if (process.platform === "linux") {
    try {
      const id = readlinkSync("/proc/self/ns/pid");
      if (regExpTest(/^pid:\[\d+\]$/, id)) pidNamespace = id;
    } catch { /* A missing namespace identity makes local PID evidence unusable. */ }
  }
  return { platform: process.platform, machineId, machineIdSource, pidNamespace, hostname: host };
}

function sameProcessDomain(recorded: Owner, current: Owner): boolean {
  const a = qualifiedLinuxDomain(recorded.domain); const b = qualifiedLinuxDomain(current.domain);
  if (a === undefined || a === null || b === undefined || b === null || a.platform !== b.platform ||
    typeof a.machineId !== "string" || a.machineId === "" || typeof b.machineId !== "string" || b.machineId === "" ||
    (a.machineIdSource !== "linux-machine-id" && a.machineIdSource !== "darwin-platform-uuid" && a.machineIdSource !== "hostname")) return false;
  const bootKind = b.platform === "linux" ? "linux" : b.platform === "darwin" ? "darwin-bootsessionuuid" : null;
  if (bootKind === null) return false;
  const matchingSource = a.machineIdSource === b.machineIdSource && a.machineId === b.machineId;
  const upgradedHostname = a.machineIdSource === "hostname" && a.machineId === b.hostname &&
    ((b.platform === "linux" && b.machineIdSource === "linux-machine-id") ||
      (b.platform === "darwin" && b.machineIdSource === "darwin-platform-uuid"));
  const unavailableQualifiedSource = b.machineIdSource === "hostname" && a.hostname === b.machineId &&
    ((a.platform === "linux" && a.machineIdSource === "linux-machine-id") ||
      (a.platform === "darwin" && a.machineIdSource === "darwin-platform-uuid"));
  if (!matchingSource && !upgradedHostname && !unavailableQualifiedSource) return false;
  if (a.machineIdSource === "hostname" || b.machineIdSource === "hostname") {
    // Hostnames can coincide on unrelated machines. Namespace inode numbers are also only
    // kernel-local, so Linux's namespace match below cannot replace equal boot evidence.
    if (stableBootKind(recorded.bootId) !== bootKind || recorded.bootId !== current.bootId) return false;
  } else if ((a.machineIdSource === "linux-machine-id" && b.platform !== "linux") ||
    (a.machineIdSource === "darwin-platform-uuid" && b.platform !== "darwin")) return false;
  if (b.platform === "linux") {
    return typeof a.pidNamespace === "string" && regExpTest(/^pid:\[\d+\]$/, a.pidNamespace) && a.pidNamespace === b.pidNamespace &&
      stableBootKind(recorded.bootId) === "linux" && stableBootKind(current.bootId) === "linux";
  }
  // Explicit null means not applicable. Missing fields in older/partial records never match.
  return a.pidNamespace === null && b.pidNamespace === null;
}

function currentBootId(): string | null {
  try {
    if (process.platform === "linux") {
      const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return regExpTest(/^[a-f0-9-]{36}$/, id) ? `linux:${id}` : null;
    }
    if (process.platform === "darwin") {
      const output = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] });
      const id = output.trim().toLowerCase();
      return regExpTest(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/, id) ? `darwin-bootsessionuuid:${id}` : null;
    }
  } catch { /* Unknown boot is not permission to reclaim a live PID. */ }
  return null;
}

function processStartIdentity(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      if (!linuxProcfsMatchesProcessPid()) return null; const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = regExpMatchAll(stat.slice(stat.lastIndexOf(")") + 2).trim(), /\S+/g)[19]?.[0];
      if (ticks !== undefined && regExpTest(/^\d+$/, ticks)) return `linux-start-ticks:${ticks}`;
    }
    if (process.platform === "darwin") {
      // Pin locale/timezone so two publishers describe the same process identically.
      const started = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 1000,
        env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (started !== "") return `darwin-start:${started}`;
    }
  } catch { /* Unknown process identity cannot prove the recorded owner is gone. */ }
  return null;
}

/** r2 Linux markers were already stable; r2 Darwin calendar boottime markers never are. */
function stableBootKind(id: string | null): "linux" | "darwin-bootsessionuuid" | null {
  if (id === null) return null;
  const match = regExpExec(/^(linux|darwin-bootsessionuuid):[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/, id);
  return match === null ? null : match[1] as "linux" | "darwin-bootsessionuuid";
}
function comparableStartIdentity(recorded: string, current: string | null): boolean {
  if (current === null) return false;
  if (process.platform === "linux") return regExpTest(/^linux-start-ticks:\d+$/, recorded) && regExpTest(/^linux-start-ticks:\d+$/, current);
  if (process.platform === "darwin") return recorded.startsWith("darwin-start:") && recorded.length > "darwin-start:".length && current.startsWith("darwin-start:") && current.length > "darwin-start:".length;
  return false;
}

export class LegacyStudioExportLockError extends Error {
  readonly code = "ELEGACYEXPORTLOCK";
  readonly sidecarPath: string;
  constructor(sidecarPath: string) {
    super(`ELEGACYEXPORTLOCK: anonymous earlier-version Studio export lock ${JSON.stringify(sidecarPath)}. Holder: host=unknown; pid=unknown; start=unknown; machine=unqualified; generation=unavailable. Its owner cannot be verified; confirm no omega dev publisher is running on any machine or PID namespace sharing this store, then remove this anonymous sidecar manually, or use another --token-file path. --reclaim-export-lock refuses anonymous records without a generation. No automatic reclamation was attempted.`);
    this.sidecarPath = sidecarPath;
    this.name = "LegacyStudioExportLockError";
  }
}

// A systemd placeholder, zero id or malformed file is UNKNOWN, not machine authority.
// Accept exactly the machine-id representation, with at most its one terminal LF.
function validLinuxMachineId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = regExpReplace(value, /\n$/, "");
  return id.length === 32 && regExpTest(/^[a-f0-9]{32}$/, id) && regExpTest(/[1-9a-f]/, id) ? id : null;
}

function qualifiedLinuxDomain(domain: ProcessDomain | undefined): ProcessDomain | undefined {
  if (domain?.platform !== "linux" || domain.machineIdSource !== "linux-machine-id") return domain;
  const machineId = validLinuxMachineId(domain.machineId);
  if (machineId !== null) return { ...domain, machineId };
  // Older owners may have recorded invalid Linux ids as qualified. Demote those too:
  // only their recorded hostname plus equal stable boot and PID namespace can recover.
  return { ...domain, machineId: typeof domain.hostname === "string" ? domain.hostname : null,
    machineIdSource: "hostname" };
}

// The explicit-confirmation model has no lease, heartbeat or filesystem-locality inference.
function qualifiedMachine(domain: ProcessDomain | undefined): boolean {
  if (domain?.platform === "linux" && domain.machineIdSource === "linux-machine-id") {
    return validLinuxMachineId(domain.machineId) !== null;
  }
  return domain?.platform === "darwin" && domain.machineIdSource === "darwin-platform-uuid" &&
    typeof domain.machineId === "string" && regExpTest(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/, domain.machineId) &&
    regExpTest(/[1-9a-f]/, domain.machineId);
}
function qualifiedSameBootDomain(recorded: Owner, current: Owner): boolean {
  return qualifiedMachine(recorded.domain) && qualifiedMachine(current.domain) &&
    stableBootKind(recorded.bootId) !== null && recorded.bootId === current.bootId;
}

/** Only canonical randomUUID generations may be supplied, never a path or an arbitrary child name. */
export function validateStudioExportLockGeneration(generation: string): string {
  if (typeof generation !== "string" || !regExpTest(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/, generation)) {
    throw reclaimRefusal("malformed generation; copy the generation id from the lock refusal");
  }
  return generation;
}
interface ExportLockSnapshot {
  readonly identity: { readonly dev: bigint; readonly ino: bigint };
  readonly entry: string;
  readonly generation: string;
  readonly owner: Owner | undefined;
}

// A single immutable owner child is the generation. Never read the export or unrelated files.
// An anonymous/file/symlink/multiple-child lock cannot be explicitly reclaimed by this protocol.
function exportLockSnapshot(lock: string): ExportLockSnapshot | undefined {
  try {
    const identity = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (identity === undefined || !identity.isDirectory() || identity.isSymbolicLink()) return undefined;
    const entries = readdirSync(lock);
    const entry = entries[0];
    if (entries.length !== 1 || entry === undefined || !regExpTest(/^owner-.*\.json$/, entry)) return undefined;
    const generation = validateStudioExportLockGeneration(entry.slice(6, -5));
    const child = path.join(lock, entry);
    const info = lstatSync(child, { bigint: true, throwIfNoEntry: false });
    if (info === undefined || !info.isFile() || info.isSymbolicLink()) return undefined;
    let owner: Owner | undefined;
    const fd = openSync(child, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) return undefined;
      if (opened.size <= 4096n) owner = parseOwner(readFileSync(fd, "utf8"), entry);
    } finally { closeSync(fd); }
    const after = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (after === undefined || !after.isDirectory() || after.isSymbolicLink() ||
      after.dev !== identity.dev || after.ino !== identity.ino) return undefined;
    return { identity, entry, generation, owner };
  } catch { return undefined; }
}

function reclaimRefusal(reason: string): Error & { code: string } {
  return Object.assign(new Error(`Studio export lock reclaim refused: ${reason}. No other generation was removed.`), { code: "EEXPORTLOCKRECLAIM" });
}

/**
 * Explicit caller confirmation, NOT death inference. Only invoke after the operator confirms that
 * no omega dev on any machine/namespace uses this store. This action never publishes or starts dev.
 * A changed/missing generation fails closed; there is no retry that could select a new generation.
 */
export function reclaimStudioExportLock(tokenFile: string, generation: string): void {
  validateStudioExportLockGeneration(generation);
  if (typeof tokenFile !== "string" || tokenFile.trim() === "" || regExpTest(/[\x00-\x1f\x7f]/, tokenFile)) {
    throw reclaimRefusal("--token-file requires a nonempty path without control characters");
  }
  const lock = `${path.resolve(tokenFile)}.lock`;
  const held = exportLockSnapshot(lock);
  if (held === undefined) throw reclaimRefusal("no readable generation-bound lock exists at --token-file");
  if (held.generation !== generation) throw reclaimRefusal("the current generation differs; obtain a fresh refusal and confirm again");
  let removed: boolean;
  try { removed = removeGeneration(lock, held.entry, held.identity); }
  catch { throw reclaimRefusal("generation removal could not be completed; inspect the lock again before retrying"); }
  if (!removed) throw reclaimRefusal("the generation disappeared or changed before removal; obtain a fresh refusal and confirm again");
}

// Only allowlisted identity metadata is rendered: never raw JSON, caught errors, keys or export bytes.
function holderDescription(owner: Owner | undefined): string {
  const domain = owner?.domain;
  const host = domain?.hostname ?? (domain?.machineIdSource === "hostname" ? domain.machineId : undefined);
  const label = typeof host === "string" && regExpTest(/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/, host) ? host : "unknown";
  const identity = owner?.startIdentity;
  const start = typeof identity === "string" && (regExpTest(/^linux-start-ticks:\d{1,20}$/, identity) ||
    regExpTest(/^darwin-start:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/, identity)) ? identity : "unknown";
  return `host=${label}; pid=${owner?.pid ?? "unknown"}; start=${start}; machine=${qualifiedMachine(domain) ? "qualified" : "unqualified"}`;
}
function exportLockRefusal(lock: string): string {
  const held = exportLockSnapshot(lock);
  const prefix = `Studio token export sidecar ${JSON.stringify(lock)} is locked by a live or unverified owner. ` +
    `Holder: ${holderDescription(held?.owner)}; generation=${held?.generation ?? "unavailable"}. ` +
    "Automatic reclamation requires qualified machine identity and the same stable boot. Linux also requires the same PID namespace and an absent PID (ESRCH); live-looking or reused PIDs require explicit recovery. Darwin permits an absent PID or mismatched process start identity. " +
    "No lease, heartbeat or filesystem-locality inference is used. Retry after a verifiable publisher exits, or use another --token-file path. ";
  if (held === undefined || !lock.endsWith(".lock") || regExpTest(/[\x00-\x1f\x7f]/, lock)) {
    return prefix + "No safe generation-bound recovery command is available. Confirm no omega dev uses this store on any machine before inspecting the sidecar manually.";
  }
  const file = path.resolve(regExpReplace(lock, /\.lock$/, ""));
  const quoted = `'${regExpReplace(file, /'/g, "'\\''")}'`;
  return prefix + "For explicit recovery, confirm no omega dev publisher is running on any machine or PID namespace sharing this store, " +
    `then remove only this generation by running:\nomega dev --reclaim-export-lock ${held.generation} --token-file ${quoted}\n` +
    "This command only removes the confirmed sidecar generation and exits; rerun omega dev to publish.";
}

// /proc/self/ns/pid identifies the caller's active namespace even with ancestor-numbered procfs.
// Numeric self equality is NOT a namespace proof and cannot bind a later stat across remounts.
// Retain the r4h marker/start capture only as legacy diagnostic metadata, never as death authority.
function linuxProcfsMatchesProcessPid(): boolean {
  try { return readlinkSync("/proc/self") === String(process.pid); }
  catch { return false; }
}

// JSON fields are data only when OWN. Never let ambient Object.prototype supply owner authority.
// Copy only validated primitive fields into null-prototype records (including the nested domain).
function ownOwnerField(value: object, name: string): unknown {
  return Object.hasOwn(value, name) ? ownField(value, name) : undefined;
}
function normalizedOwnerRecord(value: object): Partial<Owner> {
  const owner: { -readonly [K in keyof Owner]?: Owner[K] } = Object.create(null);
  const version = ownOwnerField(value, "version"); const nonce = ownOwnerField(value, "nonce");
  const pid = ownOwnerField(value, "pid"); const bootId = ownOwnerField(value, "bootId");
  const startIdentity = ownOwnerField(value, "startIdentity"); const createdAt = ownOwnerField(value, "createdAt");
  if (version === 1) owner.version = version;
  if (typeof nonce === "string") owner.nonce = nonce;
  if (typeof pid === "number") owner.pid = pid;
  if (bootId === null || typeof bootId === "string") owner.bootId = bootId;
  if (typeof startIdentity === "string") owner.startIdentity = startIdentity;
  if (typeof createdAt === "number") owner.createdAt = createdAt;
  const marker = ownOwnerField(value, "linuxProcfsPidBound");
  if (typeof marker === "boolean") owner.linuxProcfsPidBound = marker; // Compatibility only, not authority.
  const domain = normalizedOwnerDomain(ownOwnerField(value, "domain"));
  if (domain !== undefined) owner.domain = domain;
  return owner;
}
function normalizedOwnerDomain(value: unknown): ProcessDomain | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const platform = ownOwnerField(value, "platform"); const machineId = ownOwnerField(value, "machineId");
  const machineIdSource = ownOwnerField(value, "machineIdSource"); const pidNamespace = ownOwnerField(value, "pidNamespace");
  // Platform qualification is separate from parsing; missing namespace is NOT explicit null.
  if (typeof platform !== "string" || (machineId !== null && typeof machineId !== "string") ||
    (machineIdSource !== null && machineIdSource !== "linux-machine-id" && machineIdSource !== "darwin-platform-uuid" && machineIdSource !== "hostname") ||
    (pidNamespace !== null && typeof pidNamespace !== "string")) return undefined;
  const domain: { -readonly [K in keyof ProcessDomain]: ProcessDomain[K] } = Object.assign(Object.create(null),
    { platform: platform as NodeJS.Platform, machineId, machineIdSource, pidNamespace });
  const host = ownOwnerField(value, "hostname");
  if (host === null || typeof host === "string") domain.hostname = host;
  return domain;
}

// Imported last (imports are hoisted).
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

// Imported last (imports are hoisted).
import { ownField, regExpMatchAll } from "../own-fields.js";
