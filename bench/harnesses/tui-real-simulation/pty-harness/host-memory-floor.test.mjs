// Unit regression for the shard memory floors.
//
// The defect: `campaign-supervisor.sh` guarded memory by reading `free -m`
// INSIDE the colima VM, while `batch-drive.mjs` and every runner it spawns
// execute on the HOST. On 2026-07-28 shard 1 of the `goal10k` campaign died
// with `batch-drive exit 137` — SIGKILL — while that guard was reading
// 10.7-11.3 GiB available and passing its 4 096 MiB floor on every sample.
//
// The measurements these thresholds come from are in host-memory-floor.mjs.

import { strict as assert } from "node:assert";
import test from "node:test";
import {
  DARWIN_PRESSURE_CRITICAL,
  DEFAULT_HOST_SWAP_FLOOR_MB,
  DEFAULT_VM_FLOOR_MB,
  formatMemoryVerdict,
  memoryFloorVerdict,
  parseFreeAvailableMb,
  parseSwapUsage,
  sampleHostMemory,
  sampleVmMemory,
} from "./host-memory-floor.mjs";

/** The host sample measured while shard 2 was live and the machine was working. */
const HEALTHY_HOST = { platform: "darwin", availableMb: 8281, freeMb: 79, swapFreeMb: 1724, swapUsedMb: 14660, pressureLevel: 2 };

test("the VM-only guard is reproduced: a healthy VM is not evidence about the host", () => {
  // Exactly the pair measured at 2026-07-28 12:30, when batch-drive was SIGKILLed:
  // the VM number the old guard read, beside the host it never looked at.
  const verdict = memoryFloorVerdict({
    host: { platform: "darwin", availableMb: 61, freeMb: 61, swapFreeMb: 96, pressureLevel: DARWIN_PRESSURE_CRITICAL },
    vm: { availableMb: 10_770 },
  });
  assert.equal(verdict.ok, false, "the old guard passed here; this one must not");
  assert.ok(verdict.breaches.every((breach) => breach.machine === "host"));
  // Both host signals fire, and each names itself so the log is attributable.
  assert.deepEqual(new Set(verdict.breaches.map((breach) => breach.signal)), new Set(["pressure", "swap"]));
});

test("the VM floor it replaces still holds, with the same default", () => {
  assert.equal(DEFAULT_VM_FLOOR_MB, 4096);
  // 1606MiB is the minimum measured across 385 samples, all of them DURING a
  // shard — i.e. entirely inside the window the old guard never looked at.
  const verdict = memoryFloorVerdict({ host: HEALTHY_HOST, vm: { availableMb: 1606 } });
  assert.equal(verdict.ok, false, "1606MiB was measured DURING a shard and must be a breach");
  assert.equal(verdict.breaches[0].machine, "vm");
  assert.match(verdict.breaches[0].detail, /colima VM available 1606MiB < 4096MiB/);
});

test("the machine measured healthy for 385 samples is not stopped", () => {
  // Warn-level pressure and near-zero free memory are the NORMAL state of a
  // darwin host. A floor that stops there stops every campaign, forever.
  const verdict = memoryFloorVerdict({ host: HEALTHY_HOST, vm: { availableMb: 11_330 } });
  assert.equal(verdict.ok, true, formatMemoryVerdict(verdict));
  // The measured minimum over that window, still above the floor.
  assert.equal(
    memoryFloorVerdict({ host: { ...HEALTHY_HOST, swapFreeMb: 358 }, vm: { availableMb: 11_330 } }).ok,
    true,
  );
  assert.ok(DEFAULT_HOST_SWAP_FLOOR_MB < 358, "the floor must sit below every value measured on a working host");
});

test("a signal that cannot be read is never a breach", () => {
  // An unreadable sysctl means "we do not know", which is not "we are out of
  // memory". Treating it as a breach would stop a campaign on a missing tool.
  assert.equal(memoryFloorVerdict({ host: { platform: "darwin" }, vm: {} }).ok, true);
  assert.equal(memoryFloorVerdict({}).ok, true);
  assert.equal(memoryFloorVerdict({ host: { platform: "linux" }, vm: {} }).ok, true);
});

test("linux hosts are floored on MemAvailable, which already means what it says", () => {
  assert.equal(memoryFloorVerdict({ host: { platform: "linux", availableMb: 64 }, vm: {} }).ok, false);
  assert.equal(memoryFloorVerdict({ host: { platform: "linux", availableMb: 9000 }, vm: {} }).ok, true);
  // Free memory near zero is pathological on linux and normal on darwin, so the
  // darwin path must NOT inherit the linux floor.
  assert.equal(memoryFloorVerdict({ host: HEALTHY_HOST, vm: {} }).ok, true);
});

test("parsers read the real command output verbatim", () => {
  assert.deepEqual(
    parseSwapUsage("total = 16384.00M  used = 14683.94M  free = 1700.06M  (encrypted)"),
    { swapTotalMb: 16384, swapUsedMb: 14684, swapFreeMb: 1700 },
  );
  assert.equal(parseSwapUsage("nonsense"), undefined);
  assert.equal(
    parseFreeAvailableMb("               total        used        free      shared  buff/cache   available\nMem:           23982       12855        4666         611        7384       11126\nSwap:              0           0           0"),
    11126,
  );
  assert.equal(parseFreeAvailableMb(""), undefined);
});

test("samplers survive a machine where the commands do not exist", () => {
  const missing = () => ({ error: new Error("ENOENT"), status: null, stdout: "" });
  assert.deepEqual(sampleVmMemory({ run: missing }), {});
  const host = sampleHostMemory({ platform: "darwin", run: missing });
  assert.equal(host.platform, "darwin");
  assert.equal(host.swapFreeMb, undefined);
  assert.equal(memoryFloorVerdict({ host, vm: sampleVmMemory({ run: missing }) }).ok, true);
});

test("the verdict formats to one attributable line", () => {
  const line = formatMemoryVerdict(memoryFloorVerdict({ host: HEALTHY_HOST, vm: { availableMb: 500 } }));
  assert.match(line, /BREACH/);
  assert.match(line, /colima VM available 500MiB/);
  assert.match(line, /host_swap_free=1724MiB/);
  assert.match(formatMemoryVerdict(memoryFloorVerdict({ host: HEALTHY_HOST, vm: { availableMb: 9000 } })), /^ok /);
});

// macOS allocates swap on demand. A host that never needed any reports total=0/free=0, and
// reading that as exhaustion inverts the measurement: the healthiest state scores as the worst.
// On 2026-07-28 this stopped the campaign on a host with 62% memory free and 13 GiB available,
// and no amount of waiting would have cleared it — nothing creates a swap file on a machine that
// does not need one.
test("no swap file is not an exhausted swap file", () => {
  const verdict = memoryFloorVerdict({
    host: { platform: "darwin", availableMb: 13284, swapTotalMb: 0, swapUsedMb: 0, swapFreeMb: 0, pressureLevel: 1 },
    vm: { availableMb: 19577 },
  });
  assert.equal(verdict.ok, true, formatMemoryVerdict(verdict));
});

test("an exhausted swap file that EXISTS still breaches", () => {
  const verdict = memoryFloorVerdict({
    host: { platform: "darwin", availableMb: 13284, swapTotalMb: 20480, swapUsedMb: 20400, swapFreeMb: 80, pressureLevel: 1 },
    vm: { availableMb: 19577 },
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.breaches.some((b) => b.signal === "swap"), "the real signal must survive the fix");
});

test("an UNMEASURED swap total keeps the signal armed — unknown is not absent", () => {
  // The 12:30 sample recorded swapFreeMb and no total. Treating that as "no swap" would switch
  // the guard off for every caller written before the field existed.
  const verdict = memoryFloorVerdict({
    host: { platform: "darwin", availableMb: 61, freeMb: 61, swapFreeMb: 96, pressureLevel: DARWIN_PRESSURE_CRITICAL },
    vm: { availableMb: 10770 },
  });
  assert.ok(verdict.breaches.some((b) => b.signal === "swap"));
});

test("with no swap file, critical pressure is still the authority", () => {
  const verdict = memoryFloorVerdict({
    host: { platform: "darwin", availableMb: 900, swapTotalMb: 0, swapFreeMb: 0, pressureLevel: DARWIN_PRESSURE_CRITICAL },
    vm: { availableMb: 19577 },
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.breaches.some((b) => b.signal === "pressure"));
});
