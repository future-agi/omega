import fs, { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownField } from "../../own-fields.js";
import { readProcessStart } from "../runtime/process-owner.js";
import { classifyAllocationProcessStart } from "./workspace-allocation.js";
import {
  fixture, provider, options, launch, stopChild, cleanFixture, readHandle, waitFor, hasSignal,
  ledgerPaths, refused, reservation, snapshot,
  type AllocationFixture, type RunningChild
} from "./workspace-allocation.fixture.js";

const bootA = "11111111-2222-3333-4444-555555555555";
const bootB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("allocation owner kernel-identity comparison", () => {
  it.each([
    ["unknown versus known boot, equal ticks", "unknown-boot:12345", `${bootA}:12345`, "live"],
    ["unknown versus known boot, different ticks", "unknown-boot:12345", `${bootA}:12346`, "gone"],
    ["both boots unknown, different ticks", "unknown-boot:12345", "unknown-boot:12346", "gone"],
    ["known boots differ with equal ticks", `${bootA}:12345`, `${bootB}:12345`, "gone"],
    ["known boots differ with different ticks", `${bootA}:12345`, `${bootB}:12346`, "gone"],
    ["same known boot with different ticks", `${bootA}:12345`, `${bootA}:12346`, "gone"],
    ["identical known identity", `${bootA}:12345`, `${bootA}:12345`, "live"],
    ["identical unavailable-boot identity", "unknown-boot:12345", "unknown-boot:12345", "live"],
    ["zero ticks with unavailable boot", "unknown-boot:0", `${bootA}:0`, "live"],
    ["leading zeros do not distinguish equal ticks", "unknown-boot:00012345", `${bootA}:12345`, "live"],
    ["equal large ticks remain uncertain with unavailable boot", "unknown-boot:9007199254740993", `${bootA}:9007199254740993`, "live"],
    ["different large ticks retain integer precision", "unknown-boot:9007199254740992", `${bootA}:9007199254740993`, "gone"],
    ["missing identity", undefined, `${bootA}:12345`, "live"],
    ["both identities missing", undefined, undefined, "live"],
    ["empty identity", "", `${bootA}:12345`, "live"],
    ["missing boot component", ":12345", `${bootA}:12346`, "live"],
    ["missing ticks component", `${bootA}:`, `${bootB}:12346`, "live"],
    ["missing sentinel ticks", "unknown-boot:", `${bootA}:12346`, "live"],
    ["missing separator", `${bootA}12345`, `${bootB}:12346`, "live"],
    ["malformed known boot", "not-a-boot:12345", `${bootA}:12346`, "live"],
    ["truncated UUID boot", "11111111-2222-3333-4444:12345", `${bootA}:12346`, "live"],
    ["nondecimal ticks", `${bootA}:abc`, `${bootB}:12346`, "live"],
    ["negative ticks", `${bootA}:-1`, `${bootB}:12346`, "live"],
    ["fractional ticks", `${bootA}:1.5`, `${bootB}:12346`, "live"],
    ["scientific notation ticks", `${bootA}:1e3`, `${bootB}:12346`, "live"],
    ["extra identity component", `${bootA}:12345:extra`, `${bootB}:12346`, "live"],
    ["leading whitespace", ` ${bootA}:12345`, `${bootB}:12346`, "live"],
    ["trailing newline", `${bootA}:12345\n`, `${bootB}:12346`, "live"],
    ["trailing whitespace", `${bootA}:12345 `, `${bootB}:12346`, "live"],
    ["identical malformed identity", "malformed", "malformed", "live"],
    ["null is not an identity", null, `${bootA}:12345`, "live"],
    ["nonstring is not coerced", { toString: () => { throw new Error("Identity must not be coerced."); } }, `${bootA}:12345`, "live"]
  ] as const)("%s", (_name, recorded, current, expected) => {
    expect(classifyAllocationProcessStart(recorded, current) === expected,
      "only comparable kernel identity differences prove death").toBe(true);
    expect(classifyAllocationProcessStart(current, recorded) === expected,
      "boot availability and malformed parts are handled symmetrically").toBe(true);
  });
});

const fixtures: AllocationFixture[] = [], children: RunningChild[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await stopChild(child);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});
async function success<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch { throw new Error("Public owner-regression operation did not complete."); }
}

// Real Linux /proc and real processes/worker module instances, with only the writer's boot-ID read denied.
// The runtime CLI is the existing simulation; these tests do not qualify a container daemon or power loss.
describe.skipIf(process.platform !== "linux")("FSR5-TRUTH-01: unavailable boot identity keeps live ownership fenced", () => {
  it.each(["different-pid", "same-pid"] as const)("%s successor cannot acquire a live unknown-boot writer", async (variant) => {
    const f = fixture(); fixtures.push(f);
    const child = launch(f, { mode: "live" }, variant, new URL("./workspace-allocation-owner.child.ts", import.meta.url));
    children.push(child);
    await waitFor(() => hasSignal(f, "owner-created") || child.process.exitCode !== null || child.process.signalCode !== null);
    expect(hasSignal(f, "owner-created"), "the real provider created the unavailable-boot writer's allocation").toBe(true);
    if (variant === "different-pid") {
      const successor = launch(f, { mode: "live" }, "probe", new URL("./workspace-allocation-owner.child.ts", import.meta.url));
      children.push(successor);
      const exit = await successor.done;
      expect(exit.code === 0 && exit.signal === null, "the separate successor process completed its public-path probe").toBe(true);
    }
    await waitFor(() => hasSignal(f, "owner-probe-ready") || child.process.exitCode !== null || child.process.signalCode !== null);
    expect(hasSignal(f, "owner-probe-ready") && child.process.exitCode === null && child.process.signalCode === null,
      "the real writer remains alive after its successor completed the public-path probe").toBe(true);
    const report: unknown = JSON.parse(readFileSync(path.join(f.scratch, "owner-probe-result.json"), "utf8"));
    expect(ownField(report, "samePid") === (variant === "same-pid"), "the requested PID relationship was exercised").toBe(true);
    for (const [field, message] of [
      ["sentinelMatchesLiveKernel", "the writer recorded unknown boot while the successor read a known boot with the same real start ticks"],
      ["differentModule", "the successor has a distinct process-owner module identity"],
      ["legacyBranchReached", "the legacy classifier reached the gone or previous-incarnation branch under repair"],
      ["listedLive", "the public listing classifies the original generation as live rather than positively dead"],
      ["listingReadOnly", "listing makes no ledger, marker, root or runtime changes"],
      ["reconcileRefused", "reconciliation refuses with the live-owner fence"],
      ["reconcileUnchanged", "reconciliation leaves all filesystem identities and bytes unchanged"],
      ["adoptionRefused", "adoption refuses with the live-owner fence"],
      ["adoptionUnchanged", "adoption leaves the ownership marker and allocation unchanged"],
      ["cleanupRefused", "cleanup refuses with the live-owner fence"],
      ["cleanupUnchanged", "cleanup leaves the live root, marker and ledger unchanged"],
      ["noOwnerAppend", "no successor attempts or publishes an owner event and generation zero remains current"],
      ["noPreparation", "no refused operation reaches removal preparation"],
      ["noRuntime", "no refused operation invokes the runtime CLI"],
      ["stillSameLiveProcess", "the writer PID is alive with unchanged kernel start identity after every refusal"]
    ] as const) expect(ownField(report, field) === true, message).toBe(true);

    // Positive control: the sentinel does not prevent genuine death from enabling adoption and cleanup.
    const workspace = readHandle(f);
    await stopChild(child);
    expect((await child.done).signal === "SIGKILL", "only the exact fixture writer was terminated for the death control").toBe(true);
    let preparations = 0;
    const p = provider(f, { workspaceRemovalPreparation: async () => { preparations += 1; } });
    const dead = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(dead.length === 1 && dead[0]?.owner.gen === 0 && dead[0].owner.state === "gone",
      "ESRCH proves death even when the writer recorded an unavailable boot ID").toBe(true);
    const adopted = await success(() => p.prepareWorkspaceAdoption(workspace, options(f)));
    await success(() => p.commitWorkspaceAdoption(adopted, options(f)));
    const owned = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(owned.length === 1 && owned[0]?.owner.gen === 1 && owned[0].owner.state === "this-instance",
      "positive death permits exactly one owner generation before adoption").toBe(true);
    await success(() => p.destroyWorkspace(adopted));
    const outcome = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(preparations === 1 && outcome.state === "absent" && outcome.allocationKey === f.request.allocationKey,
      "the proven owner prepares removal once and retains the contracted terminal outcome").toBe(true);
  }, 60_000);
});

// After a reboot the process numbers begin again, so the number of a server that is gone can belong to a process of
// another user. The kernel answers kill(pid, 0) with EPERM then, also for a living server. Number 1 is always running.
describe.skipIf(process.platform !== "linux")("allocation owner whose number a process of another user has", () => {
  const otherUser = 1;
  const running = (): { boot: string; ticks: string; start: string } => {
    const start = readProcessStart(otherUser)!, split = start.indexOf(":");
    return { boot: start.slice(0, split), ticks: start.slice(split + 1), start };
  };
  const signalIsRefused = (): boolean => {
    try { process.kill(otherUser, 0); return false; } catch (error) { return ownField(error, "code") === "EPERM"; }
  };
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

  function refuseSignal(code: string): void {
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === otherUser) throw Object.assign(new Error(`kill ${code}`), { code });
      return kill(pid, signal);
    });
  }
  /** A real allocation with a file in it; only the server its reservation names is another one. */
  async function allocatedBy(processStart: string | undefined) {
    const f = fixture(); fixtures.push(f);
    const workspace = await provider(f).createAllocatedWorkspace(f.request, { files: { "keep.txt": "kept" } });
    const { digest, shard } = ledgerPaths(f);
    writeFileSync(path.join(shard, `${digest}.1`), JSON.stringify({
      ...reservation(f), owner: { pid: otherUser, hostname: hostname(), instanceId: "0123456789abcdef", processStart }
    }));
    return { f, workspace };
  }
  async function expectRecovered({ f, workspace }: Awaited<ReturnType<typeof allocatedBy>>): Promise<void> {
    const p = provider(f);
    expect((await p.listWorkspaceAllocations(options(f)))[0]?.owner).toEqual({ gen: 0, state: "gone" });
    const adopted = await p.prepareWorkspaceAdoption(workspace, options(f));
    await p.commitWorkspaceAdoption(adopted, options(f));
    expect(readFileSync(path.join(adopted.rootDir, "keep.txt"), "utf8")).toBe("kept");
    await p.destroyWorkspace(adopted);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state).toBe("absent");
  }
  async function expectFenced({ f, workspace }: Awaited<ReturnType<typeof allocatedBy>>): Promise<void> {
    const p = provider(f), before = snapshot(f.baseDir);
    expect((await p.listWorkspaceAllocations(options(f)))[0]?.owner).toEqual({ gen: 0, state: "live" });
    expect(await refused(() => p.prepareWorkspaceAdoption(workspace, options(f)), ["unsafe_destroy"])).toBe(true);
    expect(await refused(() => p.recoverWorkspaceCleanup(workspace, options(f)), ["unsafe_destroy"])).toBe(true);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request), ["unsafe_destroy"])).toBe(true);
    expect(snapshot(f.baseDir) === before, "a refused operation changes nothing").toBe(true);
  }

  it.each([
    ["an earlier boot, another start", () => `${bootA}:${running().ticks}1`],
    ["an earlier boot, the same start", () => `${bootA}:${running().ticks}`],
    ["this boot, another start", () => `${running().boot}:${running().ticks}1`]
  ] as const)("lets the next server take over: recorded on %s", async (_name, recorded) => {
    const allocation = await allocatedBy(recorded());
    refuseSignal("EPERM");
    await expectRecovered(allocation);
  });

  it("stays fenced while the recorded server runs", async () => {
    const allocation = await allocatedBy(running().start);
    refuseSignal("EPERM");
    await expectFenced(allocation);
  });
  it("stays fenced when no start was recorded", async () => {
    const allocation = await allocatedBy(undefined);
    refuseSignal("EPERM");
    await expectFenced(allocation);
  });
  it("stays fenced when the start cannot be read at the second look", async () => {
    const allocation = await allocatedBy(`${bootA}:${running().ticks}`);
    refuseSignal("EPERM");
    const read = fs.readFileSync;
    let looks = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === `/proc/${String(otherUser)}/stat` && ++looks % 2 === 0) throw new Error("not readable");
      return read(...args);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    await expectFenced(allocation);
    expect(looks, "every check looked twice").toBeGreaterThanOrEqual(8);
  });
  it("stays fenced where the system tells no start times", async () => {
    const allocation = await allocatedBy(`${bootA}:${running().ticks}`);
    refuseSignal("EPERM");
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    expect((await provider(allocation.f).listWorkspaceAllocations(options(allocation.f)))[0]?.owner).toEqual({ gen: 0, state: "live" });
  });
  it.each(["EACCES", "EINVAL", "UNKNOWN"])("stays fenced when the signal fails with %s", async (code) => {
    const allocation = await allocatedBy(`${bootA}:${running().ticks}`);
    refuseSignal(code);
    await expectFenced(allocation);
  });

  // The same two answers from the kernel itself. As root, or with number 1 of the same user, no signal is refused.
  it.runIf(signalIsRefused())("real refusal: tells a server that runs from one of an earlier boot", async () => {
    await expectFenced(await allocatedBy(running().start));
    await expectRecovered(await allocatedBy(`${bootA}:${running().ticks}`));
  });
});
