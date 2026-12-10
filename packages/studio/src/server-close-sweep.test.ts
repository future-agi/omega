import { afterEach, expect, it, vi } from "vitest";
import { createDeterministicStudioFixture } from "./fixture.js";
import { scheduleOrphanedQueueSweep } from "./runs/schedule.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const orphanSweep = vi.hoisted(() => vi.fn<(store: StudioDevStore) => Promise<void> | undefined>());
vi.mock("./runs/schedule.js", async (actual) => ({
  ...await actual<typeof import("./runs/schedule.js")>(),
  cancelOrphanedQueuedRuns: orphanSweep
}));

const INTERVAL_MS = 20;
const eventLoopTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
function timers() { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); }
async function serve() {
  const { fixture, store } = createDeterministicStudioFixture();
  return startStudioServer({ fixture, store, queuedRunsOnRestart: "cancel", orphanSweepIntervalMs: INTERVAL_MS });
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); orphanSweep.mockReset(); });

it("the scheduler joins a pending sweep and does not arm another tick", async () => {
  timers();
  const gate = deferred();
  const sweep = vi.fn(() => gate.promise);
  const stop = scheduleOrphanedQueueSweep(sweep, INTERVAL_MS);
  await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
  expect(sweep).toHaveBeenCalledOnce();
  let joined = false;
  const stopped = Promise.resolve(stop()).then(() => { joined = true; });
  try {
    await eventLoopTurn();
    expect(joined).toBe(false);
  } finally {
    gate.release();
    await stopped;
  }
  expect(joined).toBe(true);
  await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
  expect(sweep).toHaveBeenCalledOnce();
});

it.each(["initial", "periodic"])("close joins the %s sweep before closing its SQLite store", async (phase) => {
  timers();
  const gate = deferred();
  const events: string[] = [];
  if (phase === "periodic") orphanSweep.mockImplementationOnce(() => undefined);
  orphanSweep.mockImplementationOnce(async (store) => {
    await gate.promise;
    try {
      store.sqlite.prepare("SELECT 1").get();
      events.push("store open");
    } catch {
      events.push("store closed");
    }
  });
  const handle = await serve();
  let closed: Promise<void> | undefined;
  try {
    const calls = phase === "initial" ? 1 : 2;
    if (phase === "periodic") await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(orphanSweep).toHaveBeenCalledTimes(calls);
    closed = handle.close().then(() => { events.push("close resolved"); });
    await eventLoopTurn();
    expect(events).toEqual([]);
    gate.release();
    await closed;
    expect(events).toEqual(["store open", "close resolved"]);
    const store = orphanSweep.mock.calls[calls - 1]![0];
    expect(() => store.sqlite.prepare("SELECT 1").get()).toThrow();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(orphanSweep).toHaveBeenCalledTimes(calls);
  } finally {
    gate.release();
    await (closed ?? handle.close());
  }
});

it("close reports a sweep timeout without closing its SQLite store under the sweep", async () => {
  timers();
  const gate = deferred();
  const store = await StudioDevStore.open({ location: ":memory:", runtimeLeaseLiveness: true });
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  // Model a lease release queued behind a blocked sweep on the same pool.
  const expire = vi.spyOn(store.runStore.index.leases!, "expire").mockImplementation(async () => { await gate.promise; return 2; });
  orphanSweep.mockImplementationOnce(() => gate.promise);
  const handle = await serve();
  let outcome: unknown;
  const closed = handle.close().catch((error: unknown) => { outcome = error; });
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome).toMatchObject({
      errors: [expect.objectContaining({ message: "Studio orphan queue sweep did not settle within 2000 ms" })]
    });
    expect(expire).toHaveBeenCalledOnce();
    expect(() => store.sqlite.prepare("SELECT 1").get()).not.toThrow();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(orphanSweep).toHaveBeenCalledOnce();
  } finally {
    gate.release();
    await closed;
    store.close();
  }
});
