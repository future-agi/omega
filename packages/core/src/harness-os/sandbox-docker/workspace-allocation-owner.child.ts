/** Linux boot-read fault actor. Real provider records, PIDs, /proc start ticks, files and worker module instances. */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { ownField, regExpTest } from "../../own-fields.js";
import { classifyProcessOwner, currentProcessOwner, readProcessStart } from "../runtime/process-owner.js";
import {
  provider, options, reservation, snapshot, readHandle, signalFile, hasSignal, waitFor,
  type AllocationFixture
} from "./workspace-allocation.fixture.js";

const actor = new URL("./workspace-allocation-owner.child.ts", import.meta.url);
const reportName = "owner-probe-result.json";

/** Inject only the failed boot-ID read; production reads the actual PID's stat and emits its own sentinel. */
function cacheUnavailableBoot(): void {
  const read = fs.readFileSync;
  let denied = false;
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === "/proc/sys/kernel/random/boot_id") {
      denied = true;
      throw new Error("Boot identity unavailable in the writer fixture.");
    }
    return read(...args);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    const self = currentProcessOwner(), start = ownField(self, "processStart");
    if (!denied || typeof start !== "string" || !regExpTest(/^unknown-boot:[0-9]+$/u, start)) {
      throw new Error("The writer did not obtain a real unknown-boot identity.");
    }
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
}

async function liveRefusal(operation: () => Promise<unknown>): Promise<boolean> {
  try { await operation(); return false; }
  catch (error) {
    if (error === null || typeof error !== "object") return false;
    const message = ownField(error, "message");
    return ownField(error, "code") === "unsafe_destroy" && typeof message === "string" &&
      message.includes("owner pid") && message.includes("live");
  }
}

function runtimeBytes(f: AllocationFixture): string {
  return fs.existsSync(f.calls) ? fs.readFileSync(f.calls, "utf8") : "";
}

/** Run in another process or another module instance in the writer's still-live PID. */
async function probe(f: AllocationFixture): Promise<void> {
  const raw = ownField(reservation(f), "owner");
  if (raw === null || typeof raw !== "object") throw new Error("The real owner record is unavailable.");
  const pid = ownField(raw, "pid"), hostname = ownField(raw, "hostname");
  const instanceId = ownField(raw, "instanceId"), processStart = ownField(raw, "processStart");
  if (typeof pid !== "number" || typeof hostname !== "string" || typeof instanceId !== "string" || typeof processStart !== "string") {
    throw new Error("The real owner record is incomplete.");
  }
  const owner = { pid, hostname, instanceId, processStart };
  const observed = readProcessStart(pid), boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const ticks = observed?.slice(observed.indexOf(":") + 1);
  const samePid = pid === process.pid;
  process.kill(pid, 0); // Must succeed for a live owner; no synthetic isAlive probe.
  const sentinelMatchesLiveKernel = typeof ticks === "string" && regExpTest(/^[0-9]+$/u, ticks) &&
    regExpTest(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u, boot) &&
    observed === `${boot}:${ticks}` && processStart === `unknown-boot:${ticks}`;
  const differentModule = ownField(currentProcessOwner(), "instanceId") !== instanceId;
  const legacyBranchReached = classifyProcessOwner(owner) === (samePid ? "previous-incarnation" : "gone");
  let preparations = 0, appendAttempts = 0;
  const p = provider(f, {
    workspaceRemovalPreparation: async () => { preparations += 1; },
    workspaceAllocationCheckpoint: (cut) => { if (cut === "before-owner-append" || cut === "after-owner-append") appendAttempts += 1; }
  });
  const workspace = readHandle(f), before = snapshot(f.baseDir), calls = runtimeBytes(f);
  const rows = await p.listWorkspaceAllocations(options(f));
  const listedLive = rows.length === 1 && rows[0]?.owner.gen === 0 && rows[0].owner.state === "live" && rows[0].phase === "returned";
  const listingReadOnly = snapshot(f.baseDir) === before && runtimeBytes(f) === calls;
  const reconcileRefused = await liveRefusal(() => p.reconcileWorkspaceAllocation(f.request));
  const reconcileUnchanged = snapshot(f.baseDir) === before && runtimeBytes(f) === calls;
  const adoptionRefused = await liveRefusal(() => p.prepareWorkspaceAdoption(workspace, options(f)));
  const adoptionUnchanged = snapshot(f.baseDir) === before && runtimeBytes(f) === calls;
  const cleanupRefused = await liveRefusal(() => p.recoverWorkspaceCleanup(workspace, options(f)));
  const cleanupUnchanged = snapshot(f.baseDir) === before && runtimeBytes(f) === calls;
  const after = await p.listWorkspaceAllocations(options(f));
  process.kill(pid, 0);
  const stillSameLiveProcess = readProcessStart(pid) === observed;
  // Only booleans leave the probe. No handle, path, owner identity, snapshot, error or file bytes are reported.
  fs.writeFileSync(path.join(f.scratch, reportName), JSON.stringify({
    samePid, sentinelMatchesLiveKernel, differentModule, legacyBranchReached, listedLive, listingReadOnly,
    reconcileRefused, reconcileUnchanged, adoptionRefused, adoptionUnchanged, cleanupRefused, cleanupUnchanged,
    noOwnerAppend: appendAttempts === 0 && after.length === 1 && after[0]?.owner.gen === 0,
    noPreparation: preparations === 0, noRuntime: runtimeBytes(f) === calls, stillSameLiveProcess
  }), { mode: 0o600 });
}

async function samePidProbe(f: AllocationFixture): Promise<boolean> {
  // Programmatic tsx registration also works for a worker entrypoint; do not rely on inherited CLI loader flags.
  const bootstrap = `import("tsx/esm/api").then(({ tsImport }) => tsImport(${JSON.stringify(fileURLToPath(actor))}, ${JSON.stringify(import.meta.url)})).catch(() => { process.exitCode = 2; });`;
  const worker = new Worker(bootstrap, {
    eval: true, execArgv: [], workerData: { fixture: f, label: "probe" }, stdout: true, stderr: true
  });
  worker.stdout.resume(); worker.stderr.resume();
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { void worker.terminate(); resolve(false); }, 20_000);
    worker.once("error", () => { clearTimeout(timer); void worker.terminate(); resolve(false); });
    worker.once("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

async function main(): Promise<void> {
  const input: unknown = isMainThread ? JSON.parse(fs.readFileSync(process.argv[2]!, "utf8")) : workerData;
  if (input === null || typeof input !== "object") throw new Error("Owner probe input is unavailable.");
  const f = ownField(input, "fixture") as AllocationFixture;
  const label = ownField(input, "label");
  if (label === "probe") { await probe(f); return; }
  if (label !== "different-pid" && label !== "same-pid") throw new Error("Owner probe mode is unavailable.");
  cacheUnavailableBoot();
  const workspace = await provider(f).createAllocatedWorkspace(f.request, { files: { "keep.txt": "live writer fixture" } });
  fs.writeFileSync(path.join(f.scratch, "handle.json"), JSON.stringify(workspace), { mode: 0o600 });
  signalFile(f, "owner-created");
  if (label === "same-pid") {
    if (!await samePidProbe(f)) throw new Error("The same-PID successor probe failed.");
  } else {
    // The test parent owns BOTH process handles so failed assertions cannot orphan a nested child.
    await waitFor(() => hasSignal(f, reportName));
  }
  signalFile(f, "owner-probe-ready");
  // Keep the writer alive through every parent assertion. Teardown kills only this exact owned child.
  await waitFor(() => hasSignal(f, "finish-owner-probe"));
}

void main().catch(() => { process.exitCode = 2; });
