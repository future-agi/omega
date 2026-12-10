import { expect, it, vi } from "vitest";
import { createDeterministicStudioFixture } from "./fixture.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release };
}

it("reports incomplete shutdown if replica lease release is blocked", async () => {
  const { fixture, store: runs } = createDeterministicStudioFixture();
  const store = await StudioDevStore.open({ location: ":memory:", runs, runtimeLeaseLiveness: true });
  const blocked = latch(), entered = latch();
  vi.spyOn(store.runStore.index.leases!, "expire").mockImplementation(async () => {
    entered.release();
    await blocked.promise;
    return 2;
  });
  const dispose = vi.spyOn(store, "close");
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const handle = await startStudioServer({ fixture, store: runs });
  let outcome: unknown;
  const close = handle.close().then(() => { outcome = "closed"; }, (error: unknown) => { outcome = error; });
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(2_001);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).toMatchObject({ message: "Studio replica lease release did not settle within 2000 ms" });
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    blocked.release();
    await close;
    store.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
