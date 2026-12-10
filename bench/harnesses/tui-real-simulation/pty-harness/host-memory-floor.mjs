// Memory floors for a benchmark shard, on BOTH machines a shard actually uses.
//
// ── THE DEFECT ──────────────────────────────────────────────────────────────
//
// `campaign-supervisor.sh` guards memory with one check:
//
//     AVAIL=$(colima ssh -- free -m | awk '/^Mem:/{print $7}')
//     [ "$AVAIL" -ge "$MEM_FLOOR_MB" ] && break
//
// It is right about WHY it exists — the OOM killer inside that VM is global, not
// cgroup-scoped, and on 2026-07-26 it reaped the operator's postgres and
// clickhouse — and wrong about WHERE and WHEN to look. Two independent gaps:
//
//   1. WRONG MACHINE. `batch-drive.mjs`, `run-task.mjs` and the TUI under test
//      all run on the HOST. The colima VM's 24 GiB is a fixed allocation carved
//      OUT of the host's 36 GiB, so VM-available memory is close to uncorrelated
//      with host-available memory: the guard can read a healthy VM while the
//      host is out of memory and the runner is the process that dies for it.
//   2. ONLY BETWEEN SHARDS. The check runs once, before `node batch-drive.mjs`.
//      A shard then runs for tens of minutes with no memory check at all.
//
// ── MEASURED, 2026-07-28, while the `goal10k` campaign ran ──────────────────
//
// 385 samples at 10 s (64 min), host + VM together, shards in flight throughout:
//
//     host free memory        21 –  1 499 MiB     (macOS holds this near zero)
//     host swap free         358 –  2 005 MiB     (swap file grew 14.4 → 19.9 GiB)
//     host pressure level      2 (warn) for all but 2 samples
//     colima VM available   1 606 – 11 330 MiB
//     batch-drive tree RSS      ~60 MiB
//
// Two things fall out of that table:
//
//   * The VM number spent time at 1 606 MiB — 39% of the configured 4 096 MiB
//     floor — DURING shards, and nothing observed it, because nothing looks
//     between shards. The floor as written cannot see its own breach.
//   * The shard's own footprint is ~60 MiB. The host pressure is NOT the
//     shard's doing, so lowering shard concurrency (already 1 — `batch-drive`
//     iterates `for (const task of spec)` with `spawnSync`) would be a fix aimed
//     at the wrong quantity. The guard is what is broken, not the footprint.
//
// ── WHAT THIS MODULE MEASURES ───────────────────────────────────────────────
//
// On darwin, "free memory" is not the health signal — the kernel keeps it near
// zero on purpose and pages the difference into the compressor. The two signals
// that DO mean something are the kernel's own verdict and swap headroom:
//
//   * `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical.
//     Critical is precisely the state in which jetsam starts killing processes
//     that are not idle — i.e. ours. It is the kernel's opinion, not our guess.
//   * `vm.swapusage` free: when the swap file can no longer grow, pressure goes
//     critical. The floor is set BELOW every value observed on a machine that
//     kept working, so a false stop costs one re-run and a missed one costs the
//     operator's containers. Same asymmetry the VM floor already chose.
//
// On linux both host and guest use `MemAvailable`, which already means what the
// darwin numbers have to be assembled to mean.
//
// Nothing here is benchmark-aware: no family, task id or category. The pure
// functions take samples and return verdicts, so the policy is unit-tested
// without a machine in the state it describes.

import { spawnSync } from "node:child_process";

/** Floor for VM available memory. Unchanged default — the supervisor's own calibration. */
export const DEFAULT_VM_FLOOR_MB = 4096;
/**
 * Floor for host swap headroom (darwin).
 *
 * 256 MiB sits below the 358 MiB minimum measured across 385 samples of a host
 * that was under sustained warn-level pressure and still completing work, and
 * far above zero, where the kernel has no room left to page anything out.
 */
export const DEFAULT_HOST_SWAP_FLOOR_MB = 256;
/** Floor for host available memory (linux, and darwin only as a corroborating signal). */
export const DEFAULT_HOST_AVAILABLE_FLOOR_MB = 512;
/** The kernel's own "jetsam is killing live processes now" level. */
export const DARWIN_PRESSURE_CRITICAL = 4;

/** Run a command and return trimmed stdout, or undefined when it did not work. */
function readCommand(command, args, run = spawnSync) {
  try {
    const result = run(command, args, { encoding: "utf8", timeout: 15_000 });
    if (result?.error !== undefined || result?.status !== 0) return undefined;
    const out = String(result.stdout ?? "").trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** MiB from a `vm_stat` page count line. */
function pagesToMb(vmStat, label, pageSize) {
  const match = new RegExp(`${label}:\\s+(\\d+)`).exec(vmStat);
  if (match === null) return undefined;
  return Math.round((Number(match[1]) * pageSize) / 1048576);
}

/** Parse `sysctl -n vm.swapusage` output into MiB. */
export function parseSwapUsage(text) {
  const total = /total\s*=\s*([\d.]+)M/.exec(String(text ?? ""));
  const used = /used\s*=\s*([\d.]+)M/.exec(String(text ?? ""));
  const free = /free\s*=\s*([\d.]+)M/.exec(String(text ?? ""));
  if (total === null || used === null || free === null) return undefined;
  return {
    swapTotalMb: Math.round(Number(total[1])),
    swapUsedMb: Math.round(Number(used[1])),
    swapFreeMb: Math.round(Number(free[1])),
  };
}

/** Parse the `available` column of `free -m`. */
export function parseFreeAvailableMb(text) {
  const line = /^Mem:\s+.*$/m.exec(String(text ?? ""));
  if (line === null) return undefined;
  const columns = line[0].trim().split(/\s+/);
  const available = Number(columns[6]);
  return Number.isFinite(available) ? available : undefined;
}

/** Sample the machine the RUNNER executes on. */
export function sampleHostMemory({ platform = process.platform, run = spawnSync } = {}) {
  if (platform === "darwin") {
    const pageSizeRaw = readCommand("sysctl", ["-n", "hw.pagesize"], run);
    const pageSize = Number(pageSizeRaw) > 0 ? Number(pageSizeRaw) : 16384;
    const vmStat = readCommand("vm_stat", [], run) ?? "";
    const swap = parseSwapUsage(readCommand("sysctl", ["-n", "vm.swapusage"], run));
    const pressureRaw = readCommand("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], run);
    const freeMb = pagesToMb(vmStat, "Pages free", pageSize);
    const inactiveMb = pagesToMb(vmStat, "Pages inactive", pageSize);
    const purgeableMb = pagesToMb(vmStat, "Pages purgeable", pageSize);
    return {
      platform,
      // What the kernel could hand out without compressing anything further.
      ...(freeMb !== undefined && inactiveMb !== undefined
        ? { availableMb: freeMb + inactiveMb + (purgeableMb ?? 0) }
        : {}),
      ...(freeMb !== undefined ? { freeMb } : {}),
      ...(swap ?? {}),
      ...(Number.isFinite(Number(pressureRaw)) ? { pressureLevel: Number(pressureRaw) } : {}),
    };
  }
  const available = parseFreeAvailableMb(readCommand("free", ["-m"], run));
  return { platform, ...(available !== undefined ? { availableMb: available } : {}) };
}

/** Sample the colima VM the containers execute in. */
export function sampleVmMemory({ run = spawnSync } = {}) {
  const available = parseFreeAvailableMb(readCommand("colima", ["ssh", "--", "free", "-m"], run));
  return available !== undefined ? { availableMb: available } : {};
}

/**
 * Is this machine pair safe to start (or continue) a shard on?
 *
 * A signal that could not be READ is never a breach: an unreadable sysctl must
 * not stop a campaign, because "we do not know" is not "we are out of memory".
 * Every breach names the signal and both numbers, so a campaign log says which
 * machine ran out rather than leaving an exit 137 unattributed.
 */
export function memoryFloorVerdict({ host = {}, vm = {}, policy = {} } = {}) {
  const vmFloorMb = Number(policy.vmFloorMb ?? DEFAULT_VM_FLOOR_MB);
  const hostSwapFloorMb = Number(policy.hostSwapFloorMb ?? DEFAULT_HOST_SWAP_FLOOR_MB);
  const hostAvailableFloorMb = Number(policy.hostAvailableFloorMb ?? DEFAULT_HOST_AVAILABLE_FLOOR_MB);
  const breaches = [];

  if (Number.isFinite(vm.availableMb) && vm.availableMb < vmFloorMb) {
    breaches.push({
      machine: "vm",
      signal: "available",
      valueMb: vm.availableMb,
      floorMb: vmFloorMb,
      detail: `colima VM available ${vm.availableMb}MiB < ${vmFloorMb}MiB`,
    });
  }

  if (host.platform === "darwin") {
    // The kernel's own verdict outranks any threshold we could pick.
    if (Number.isFinite(host.pressureLevel) && host.pressureLevel >= DARWIN_PRESSURE_CRITICAL) {
      breaches.push({
        machine: "host",
        signal: "pressure",
        valueMb: host.pressureLevel,
        floorMb: DARWIN_PRESSURE_CRITICAL,
        detail: `host memory pressure CRITICAL (${host.pressureLevel}) — jetsam kills live processes at this level`,
      });
    }
    // Swap headroom is only a signal when there IS a swap file. macOS allocates swap on demand,
    // so a host that has never needed any reports `total = 0.00M, free = 0.00M` — and reading
    // that as "swap exhausted" inverts the measurement completely: the healthiest possible state
    // scores as the worst one. On 2026-07-28 this stopped the campaign dead on a host with 62%
    // memory free and 13 GiB available, and would have kept stopping it forever, because no
    // amount of waiting creates a swap file on a machine that does not need one.
    //
    // `total > 0` is the whole guard. Once a swap file exists, free space in it means what the
    // floor was calibrated against; until then the kernel's own pressure level, checked above,
    // is the authority — and it is a better one, since it accounts for the compressor.
    // Only an EXPLICIT zero disables the signal. An absent `swapTotalMb` means we did not
    // measure it, not that there is no swap — and a sample that never recorded a total came from
    // a machine that had one. Treating unknown as absent would silently switch off a safety
    // signal on every caller that predates this field, which is the opposite of conservative.
    const swapAbsent = Number.isFinite(host.swapTotalMb) && host.swapTotalMb <= 0;
    if (!swapAbsent && Number.isFinite(host.swapFreeMb) && host.swapFreeMb < hostSwapFloorMb) {
      breaches.push({
        machine: "host",
        signal: "swap",
        valueMb: host.swapFreeMb,
        floorMb: hostSwapFloorMb,
        detail: `host swap free ${host.swapFreeMb}MiB < ${hostSwapFloorMb}MiB`,
      });
    }
  } else if (Number.isFinite(host.availableMb) && host.availableMb < hostAvailableFloorMb) {
    breaches.push({
      machine: "host",
      signal: "available",
      valueMb: host.availableMb,
      floorMb: hostAvailableFloorMb,
      detail: `host available ${host.availableMb}MiB < ${hostAvailableFloorMb}MiB`,
    });
  }

  return { ok: breaches.length === 0, breaches, host, vm };
}

/** One line a shell can log verbatim. */
export function formatMemoryVerdict(verdict) {
  const host = verdict?.host ?? {};
  const vm = verdict?.vm ?? {};
  const parts = [
    `vm=${Number.isFinite(vm.availableMb) ? `${vm.availableMb}MiB` : "unknown"}`,
    `host_avail=${Number.isFinite(host.availableMb) ? `${host.availableMb}MiB` : "unknown"}`,
    `host_swap_free=${Number.isFinite(host.swapFreeMb) ? `${host.swapFreeMb}MiB` : "unknown"}`,
    `host_pressure=${Number.isFinite(host.pressureLevel) ? host.pressureLevel : "unknown"}`,
  ];
  const state = verdict?.ok === true ? "ok" : `BREACH(${(verdict?.breaches ?? []).map((b) => b.detail).join("; ")})`;
  return `${state} ${parts.join(" ")}`;
}

export function readMemoryFloorVerdict(policy = {}) {
  return memoryFloorVerdict({ host: sampleHostMemory(), vm: sampleVmMemory(), policy });
}

// CLI: `node host-memory-floor.mjs [--json] [--watch <seconds>] [--vm-floor N]`.
// Exit 0 when every floor holds, 1 when one is breached, so a shell can branch
// on it directly. `--watch` prints one line per breach and never exits on its
// own, so a supervisor can run it beside a shard and get an attributable log
// line instead of a mysterious exit 137.
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const valueAfter = (flag) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const policy = {
    ...(valueAfter("--vm-floor") !== undefined ? { vmFloorMb: Number(valueAfter("--vm-floor")) } : {}),
    ...(valueAfter("--host-swap-floor") !== undefined
      ? { hostSwapFloorMb: Number(valueAfter("--host-swap-floor")) }
      : {}),
  };
  const watchSeconds = Number(valueAfter("--watch") ?? 0);
  const emit = (verdict) => {
    process.stdout.write(
      args.includes("--json")
        ? `${JSON.stringify(verdict)}\n`
        : `${formatMemoryVerdict(verdict)}\n`,
    );
  };
  if (watchSeconds > 0) {
    const tick = () => {
      const verdict = readMemoryFloorVerdict(policy);
      if (!verdict.ok) emit(verdict);
    };
    tick();
    setInterval(tick, watchSeconds * 1000);
  } else {
    const verdict = readMemoryFloorVerdict(policy);
    emit(verdict);
    process.exit(verdict.ok ? 0 : 1);
  }
}
