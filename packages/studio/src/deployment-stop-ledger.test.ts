// Deterministic cancellation gates with real state files, SQLite receipts and the registry; no provider or network.
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol";
import { StudioRunRegistry } from "./active-runs.js";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { bindStudioDeploymentStop } from "./deployment-stop-effects.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import type { StudioServerState } from "./routes/route.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
};
interface Row {
  runId: string; receiptId: string; by: string; settled: boolean;
  receipt?: { status: string; threadId: string | null };
}
const saved = (file: string): { stopped: unknown; cancellations?: Row[] } => JSON.parse(readFileSync(file, "utf8"));
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const view = (id: string, status: StudioRunView["status"] = "running"): StudioRunView => ({ id, status, threadId: null } as StudioRunView);
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-stop-ledger-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite"), audit = path.join(dir, "audit.sqlite");
  const rows = new Map<string, StudioRunView>();
  const cancel = vi.fn(async (id: string) => {
    const run = view(id, "cancelled"); rows.set(id, run); return run;
  });
  let log = await StudioReceiptLog.open(audit, () => new Date());
  let stop = StudioDeploymentStop.open(location, log);
  let registry = new StudioRunRegistry();
  const index = { list: () => [...rows.values()], get: (id: string) => rows.get(id) };
  const bind = () => bindStudioDeploymentStop({
    controls: { deploymentStop: stop, receipts: log }, reads: { registry }, executions: new Map(),
    devStore: { index, runStore: { index, events: {} } }
  } as unknown as StudioServerState, cancel);
  bind();
  cleanups.push(async () => { await Promise.allSettled([...registry.completions]); await stop.close(); log.close(); });
  return {
    location, file: `${location}.deployment-stop.json`, rows, cancel,
    get log() { return log; }, get stop() { return stop; }, get registry() { return registry; },
    async restart() {
      await stop.close(); log.close();
      log = await StudioReceiptLog.open(audit, () => new Date());
      stop = StudioDeploymentStop.open(location, log); registry = new StudioRunRegistry(); bind();
      await Promise.all([...registry.completions]);
    }
  };
}

describe("durable deployment cancellation ledger", () => {
  it.each([
    { recovery: "retry", committed: false }, { recovery: "restart", committed: false },
    { recovery: "retry", committed: true }, { recovery: "restart", committed: true }
  ] as const)("P2-1 enrolls an id identified after the drain snapshot before cancel, then replays its append ($recovery, committed=$committed)", async ({ recovery, committed }) => {
    const f = await fixture(), controller = new AbortController();
    f.registry.controllers.add(controller);
    let beforeCancel: Row | undefined;
    f.cancel.mockImplementation(async (id) => {
      beforeCancel = saved(f.file).cancellations?.find((row) => row.runId === id);
      const run = view(id, "cancelled"); f.rows.set(id, run); return run;
    });
    const append = f.log.append.bind(f.log);
    const failure = vi.spyOn(f.log, "append").mockImplementation(async (draft) => {
      if (draft.action === "run.cancel") {
        if (committed) await append(draft);
        throw new Error("late cancellation audit unavailable");
      }
      return append(draft);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopped = f.stop.stop({ by: "original", cancelInFlight: true }).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    f.rows.set("late", view("late")); f.registry.runControllers.set("late", controller); f.registry.touch("late");
    expect(await stopped).toBeInstanceOf(AggregateError);
    await Promise.allSettled([...f.registry.completions]);
    expect(controller.signal.aborted).toBe(true);
    expect(beforeCancel).toMatchObject({ runId: "late", receiptId: expect.any(String), by: "original", settled: false });
    const pending = saved(f.file).cancellations?.find((row) => row.runId === "late");
    expect(pending).toMatchObject({ receiptId: beforeCancel?.receiptId, settled: false, receipt: { status: "cancelled" } });
    failure.mockRestore();
    f.registry.runControllers.delete("late"); f.registry.controllers.delete(controller);
    if (recovery === "restart") await f.restart();
    else await f.stop.stop({ by: "retry" });
    const receipts = (await f.log.list()).receipts.filter((receipt) => receipt.action === "run.cancel");
    expect(receipts).toEqual([expect.objectContaining({ id: beforeCancel?.receiptId, runId: "late", actor: "original" })]);
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect(saved(f.file).cancellations?.find((row) => row.runId === "late")?.settled).toBe(true);
    expect((await f.log.verify()).ok).toBe(true);
  });

  it.each(["retry", "restart", "resume-restart"] as const)("P2-2 preserves timed-out targets after stop completes and recovers a later failed append on %s", async (recovery) => {
    const f = await fixture(), held = gate(), failed = gate();
    cleanups.push(async () => { held.release(); await turn(); });
    f.rows.set("slow", view("slow"));
    f.cancel.mockImplementation(async (id) => {
      await held.promise;
      const run = view(id, "cancelled"); f.rows.set(id, run); return run;
    });
    const append = f.log.append.bind(f.log);
    const failure = vi.spyOn(f.log, "append").mockImplementation(async (draft) => {
      if (draft.action === "run.cancel") { failed.release(); throw new Error("post-timeout append failed"); }
      return append(draft);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = f.stop.stop({ by: "timeout-operator", cancelInFlight: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await stopping;
    const original = (await f.log.list()).receipts.find((receipt) => receipt.action === "deployment.stop");
    expect(original).toMatchObject({ detail: { cancelled: 0, incomplete: 1 } });
    const reserved = saved(f.file).cancellations?.find((row) => row.runId === "slow");
    expect(reserved).toMatchObject({ receiptId: expect.any(String), settled: false });
    if (recovery === "resume-restart") await f.stop.resume({ by: "resumer" });
    held.release(); await failed.promise; await turn();
    expect(saved(f.file).cancellations?.find((row) => row.runId === "slow")).toMatchObject({
      receiptId: reserved?.receiptId, settled: false, receipt: { status: "cancelled" }
    });
    failure.mockRestore();
    if (recovery === "retry") await f.stop.stop({ by: "retry" });
    else await f.restart();
    const receipts = (await f.log.list()).receipts;
    expect(receipts.filter((receipt) => receipt.action === "run.cancel")).toEqual([
      expect.objectContaining({ id: reserved?.receiptId, actor: "timeout-operator", runId: "slow" })
    ]);
    expect(receipts.find((receipt) => receipt.id === original?.id)).toEqual(original);
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect((await f.log.verify()).ok).toBe(true);
  });

  it("P2-3 deduplicates the receipt, not cancellation or settlement of a newly registered attempt", async () => {
    const f = await fixture(), controller = new AbortController(), held = gate();
    cleanups.push(async () => { held.release(); await turn(); });
    f.rows.set("same-run", view("same-run", "waiting")); f.registry.controllers.add(controller);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = f.stop.stop({ by: "attempt-operator", cancelInFlight: true });
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(async () => expect((await f.log.list()).receipts.filter((receipt) => receipt.action === "run.cancel")).toHaveLength(1));
    const first = (await f.log.list()).receipts.find((receipt) => receipt.action === "run.cancel")!;
    await vi.advanceTimersByTimeAsync(4_000);
    f.cancel.mockImplementationOnce(async (id) => { await held.promise; return view(id, "cancelled"); });
    f.registry.runControllers.set("same-run", controller); f.registry.touch("same-run");
    expect(controller.signal.aborted).toBe(true);
    await turn();
    expect(f.cancel).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    const original = (await f.log.list()).receipts.find((receipt) => receipt.action === "deployment.stop" && receipt.detail.cancelled !== undefined);
    expect(original).toMatchObject({ detail: { cancelled: 1, incomplete: 1 } });
    held.release(); await Promise.all([...f.registry.completions]);
    const receipts = (await f.log.list()).receipts;
    expect(receipts.filter((receipt) => receipt.action === "run.cancel")).toEqual([first]);
    expect(receipts.find((receipt) => receipt.id === original?.id)).toEqual(original);
    expect(receipts.filter((receipt) => receipt.detail.cancelledLate === 1)).toHaveLength(1);
    f.registry.runControllers.delete("same-run"); f.registry.controllers.delete(controller);
    await f.stop.stop({ by: "duplicate" });
    expect(f.cancel).toHaveBeenCalledTimes(2);
    expect((await f.log.verify()).ok).toBe(true);
  });

  it("replays all snapshot targets, preserving a cancelled row after an append failure", async () => {
    const f = await fixture(); f.rows.set("first", view("first")); f.rows.set("second", view("second"));
    const enrolled: string[][] = [];
    f.cancel.mockImplementation(async (id) => {
      enrolled.push((saved(f.file).cancellations ?? []).map((row) => row.runId).sort());
      const run = view(id, "cancelled"); f.rows.set(id, run); return run;
    });
    const append = f.log.append.bind(f.log);
    const failure = vi.spyOn(f.log, "append").mockImplementation(async (draft) => {
      if (draft.action === "run.cancel" && draft.runId === "first") throw new Error("snapshot append failed");
      return append(draft);
    });
    await expect(f.stop.stop({ by: "snapshot-operator", cancelInFlight: true })).rejects.toThrow();
    expect(enrolled).toEqual([["first", "second"], ["first", "second"]]);
    failure.mockRestore(); await f.restart();
    expect((await f.log.list()).receipts.filter((receipt) => receipt.action === "run.cancel")).toHaveLength(2);
    expect(f.cancel).toHaveBeenCalledTimes(2);
    expect((await f.log.verify()).ok).toBe(true);
  });

  it("does not discard a reserved receipt if cancellation completed before its payload was saved", async () => {
    const f = await fixture();
    await f.stop.stop({ by: "crash-operator", cancelInFlight: true });
    await writeFile(f.file, JSON.stringify({ ...f.stop.state(), cancellations: [
      { runId: "crashed", receiptId: "reserved-before-crash", by: "crash-operator", settled: false }
    ] }));
    f.rows.set("crashed", view("crashed", "cancelled"));
    f.cancel.mockRejectedValue(new Error("already terminal"));
    await f.restart();
    expect((await f.log.list()).receipts.filter((receipt) => receipt.action === "run.cancel")).toEqual([
      expect.objectContaining({ id: "reserved-before-crash", actor: "crash-operator", runId: "crashed", detail: { status: "cancelled" } })
    ]);
  });
});

describe("cancellation ledger recovery fences", () => {
  it.each(["first", "second"] as const)("L1C2-A retries a stopped snapshot after enrollment fails at %s", async (failedId) => {
    const f = await fixture();
    for (const id of ["first", "second"]) {
      f.rows.set(id, view(id));
      const controller = new AbortController();
      f.registry.controllers.add(controller); f.registry.runControllers.set(id, controller);
    }
    const enroll = f.stop.enrollCancellation.bind(f.stop);
    const failure = vi.spyOn(f.stop, "enrollCancellation").mockImplementation((id, by, fresh) => {
      if (id === failedId) throw new Error("snapshot enrollment unavailable");
      return enroll(id, by, fresh);
    });
    await expect(f.stop.stop({ by: "snapshot-owner", cancelInFlight: true })).rejects.toThrow("snapshot enrollment unavailable");
    expect(saved(f.file).stopped).toMatchObject({ by: "snapshot-owner", cancelInFlight: true });
    const reserved = saved(f.file).cancellations ?? [];
    expect(reserved.map((row) => row.runId)).toEqual(failedId === "first" ? [] : ["first"]);
    expect(f.cancel).not.toHaveBeenCalled();
    failure.mockRestore();
    await f.stop.stop({ by: "retry-owner" });
    expect(f.cancel.mock.calls.map(([id]) => id).sort()).toEqual(["first", "second"]);
    const ledger = saved(f.file).cancellations ?? [];
    expect(ledger).toHaveLength(2);
    expect(ledger.every((row) => row.by === "snapshot-owner" && row.settled)).toBe(true);
    for (const row of reserved) expect(ledger.find((next) => next.runId === row.runId)?.receiptId).toBe(row.receiptId);
    await f.stop.stop({ by: "duplicate-retry" });
    expect(f.cancel).toHaveBeenCalledTimes(2);
    expect((await f.log.list()).receipts.filter((row) => row.action === "run.cancel")).toHaveLength(2);
    expect((await f.log.verify()).ok).toBe(true);
  });

  it("L1C2-A-prime recovers a crash between stopped persistence and the first enrollment on binding", async () => {
    const f = await fixture();
    // Persist exactly the crash-gap state, with no ledger and no stop receipt.
    await writeFile(f.file, JSON.stringify({ stopped: {
      at: "2026-11-16T00:00:00.000Z", by: "crash-owner", cancelInFlight: true
    } }));
    f.rows.set("missed-at-crash", view("missed-at-crash"));
    expect(saved(f.file).cancellations).toBeUndefined();
    await f.restart();
    expect(f.cancel.mock.calls).toEqual([["missed-at-crash"]]);
    expect(saved(f.file).cancellations).toEqual([
      expect.objectContaining({ runId: "missed-at-crash", by: "crash-owner", settled: true })
    ]);
    await f.stop.recover();
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect((await f.log.list()).receipts.filter((row) => row.action === "run.cancel")).toEqual([
      expect.objectContaining({ runId: "missed-at-crash", actor: "crash-owner" })
    ]);
    expect((await f.log.verify()).ok).toBe(true);
  });

  it("L1C2-A-prime explicit recovery enrolls a registered id missing from an empty ledger and index", async () => {
    const f = await fixture(), controller = new AbortController();
    await f.stop.stop({ by: "registry-owner", cancelInFlight: true });
    f.registry.controllers.add(controller); f.registry.runControllers.set("registry-only", controller);
    expect(f.rows.size).toBe(0);
    expect(f.stop.pendingCancellations()).toEqual([]);
    await f.stop.recover();
    expect(f.cancel.mock.calls).toEqual([["registry-only"]]);
    expect(saved(f.file).cancellations).toEqual([
      expect.objectContaining({ runId: "registry-only", by: "registry-owner", settled: true })
    ]);
  });

  it("L1C2-B late cancellation after close cannot overwrite a reopened controller's resumed state", async () => {
    const f = await fixture(), held = gate(), finished = gate();
    cleanups.push(async () => { held.release(); await turn(); });
    f.rows.set("closing-run", view("closing-run"));
    f.cancel.mockImplementation(async (id) => {
      await held.promise;
      const run = view(id, "cancelled"); f.rows.set(id, run); return run;
    });
    const record = f.stop.recordCancellation.bind(f.stop);
    vi.spyOn(f.stop, "recordCancellation").mockImplementation((row, receipt, settled) => {
      const next = record(row, receipt, settled);
      if (settled) finished.release();
      return next;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = f.stop.stop({ by: "closing-owner", cancelInFlight: true });
    await vi.advanceTimersByTimeAsync(5_000); await stopping;
    expect(f.stop.pendingCancellations()).toHaveLength(1);
    await f.stop.close();
    const reopened = StudioDeploymentStop.open(f.location, f.log);
    cleanups.push(async () => { await reopened.close(); });
    await reopened.resume({ by: "new-owner" });
    const resumed = readFileSync(f.file, "utf8");
    expect(saved(f.file).stopped).toBeNull();
    held.release(); await finished.promise;
    expect(readFileSync(f.file, "utf8")).toBe(resumed);
    expect(reopened.state()).toEqual({ stopped: null });
    expect(f.stop.pendingCancellations()).toHaveLength(1);
    // Both record and fresh enrollment must be no-ops against the closed writer.
    f.stop.enrollCancellation("after-close", "stale-owner");
    expect(readFileSync(f.file, "utf8")).toBe(resumed);
    expect(f.stop.pendingCancellations().map((row) => row.runId)).toEqual(["closing-run"]);
    expect((await f.log.list()).receipts.filter((row) => row.action === "run.cancel")).toHaveLength(1);
    expect((await f.log.verify()).ok).toBe(true);
  });

  it.each(["identified", "timeout"] as const)("L1C2-C resumed recovery leaves unrelated unidentified work alone on %s", async (mode) => {
    const f = await fixture(), controller = new AbortController(), held = gate(), finished = gate();
    cleanups.push(async () => { held.release(); await turn(); });
    await f.stop.stop({ by: "original-owner", cancelInFlight: true });
    const reserved = f.stop.enrollCancellation("owed", "original-owner");
    f.rows.set("owed", view("owed"));
    await f.stop.resume({ by: "resume-owner" });
    f.registry.controllers.add(controller); f.rows.set("unrelated", view("unrelated"));
    const record = f.stop.recordCancellation.bind(f.stop);
    vi.spyOn(f.stop, "recordCancellation").mockImplementation((row, receipt, settled) => {
      const next = record(row, receipt, settled);
      if (row.runId === "owed" && settled) finished.release();
      return next;
    });
    f.cancel.mockImplementation(async (id) => {
      if (id === "owed") await held.promise;
      f.registry.cancel(id, new Error("fixture cancellation"));
      const run = view(id, "cancelled"); f.rows.set(id, run); return run;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const recovering = f.stop.recover();
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "identified") {
      f.registry.runControllers.set("unrelated", controller); f.registry.touch("unrelated");
      await turn();
    } else await vi.advanceTimersByTimeAsync(5_000);
    held.release(); await recovering; await finished.promise;
    expect(controller.signal.aborted).toBe(false);
    expect(f.cancel.mock.calls).toEqual([["owed"]]);
    expect(f.rows.get("unrelated")?.status).toBe("running");
    expect(saved(f.file).stopped).toBeNull();
    expect(saved(f.file).cancellations).toEqual([
      expect.objectContaining({ runId: "owed", receiptId: reserved.receiptId, by: "original-owner", settled: true })
    ]);
    expect((await f.log.list()).receipts.filter((row) => row.action === "run.cancel")).toEqual([
      expect.objectContaining({ id: reserved.receiptId, runId: "owed", actor: "original-owner" })
    ]);
    expect((await f.log.verify()).ok).toBe(true);
  });
});
