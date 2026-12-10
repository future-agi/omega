import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableRunController,
  EchoModelProvider,
  FileDurableRunStore,
  InMemoryDurableRunStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  SqliteDurableRunStore,
  type AgentSpec,
  type DurableRunStore
} from "./index.js";
import { writeStoreFile } from "../../../scripts/lib/store-text.mjs";

const START = Date.parse("2026-10-30T00:00:00.000Z");
const STALE_AFTER_MS = 30_000;
const RECOVERED = "Recovered stale running job for redispatch.";
const agent: AgentSpec = {
  id: "stale-liveness-agent",
  name: "Stale Liveness Agent",
  instructions: "Complete the durable run.",
  model: "echo"
};
type Backend = "memory" | "file" | "sqlite";
const dirs: string[] = [];
const closeStores: Array<() => void> = [];

beforeEach(() => {
  // Keep filesystem locks and runtime timers real; only wall-clock timestamps are controlled.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const close of closeStores.splice(0)) close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(backend: Backend) {
  const dir = await mkdtemp(join(tmpdir(), "omega-stale-liveness-"));
  dirs.push(dir);
  const storePath = join(dir, backend === "sqlite" ? "runs.sqlite" : "runs.json");
  let store: DurableRunStore;
  if (backend === "sqlite") {
    const sqlite = await SqliteDurableRunStore.open(storePath);
    closeStores.push(() => sqlite.close());
    store = sqlite;
  } else {
    store = backend === "file" ? new FileDurableRunStore(storePath) : new InMemoryDurableRunStore();
  }
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const run = vi.spyOn(runtime, "run");
  const owner = new DurableRunController({ runtime, store, trace: new InMemoryTraceSink() });
  const rescuer = new DurableRunController({ runtime, store, trace: new InMemoryTraceSink() });
  return { store, storePath, owner, rescuer, run };
}

for (const backend of ["memory", "file", "sqlite"] as const) {
  describe(`stale recovery uses record liveness (${backend})`, () => {
    for (const progress of ["update", "checkpoint"] as const) {
      it(`does not redispatch an old claim with a recent ${progress}`, async () => {
        const { store, owner, rescuer, run } = await fixture(backend);
        const queued = await owner.submit(agent, { input: "active work" });
        const claimed = await owner.claim(queued.id, { workerId: "owner" });
        expect(rescuer.leaseStore).toBeUndefined();

        vi.setSystemTime(START + 59_000);
        if (progress === "update") {
          await store.update(queued.id, { metadata: { completedSteps: 1 } });
        } else {
          await store.checkpoint(queued.id, { status: "running", reason: "Completed step one." });
        }
        const live = await store.get(queued.id);
        expect(live?.startedAt).toBe(claimed.startedAt);
        expect(live?.updatedAt).toBe(new Date(START + 59_000).toISOString());

        vi.setSystemTime(START + 60_000);
        expect(await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS })).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
        expect(await store.get(queued.id)).toEqual(live);

        // Recovery becomes eligible at the last write's threshold, not the original claim's.
        vi.setSystemTime(START + 59_000 + STALE_AFTER_MS);
        const recovered = await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS });
        expect(recovered?.id).toBe(queued.id);
        expect(recovered?.status).toBe("succeeded");
        expect(recovered?.checkpoints.filter((checkpoint) => checkpoint.reason === RECOVERED)).toHaveLength(1);
        expect(run).toHaveBeenCalledTimes(1);
      });
    }

    it("recovers an orphan once when both timestamps reach the stale threshold", async () => {
      const { owner, rescuer, run } = await fixture(backend);
      const queued = await owner.submit(agent, { input: "orphaned work" });
      const claimed = await owner.claim(queued.id, { workerId: "dead-owner" });
      expect(claimed.updatedAt).toBe(claimed.startedAt);

      vi.setSystemTime(START + STALE_AFTER_MS - 1);
      expect(await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS })).toBeUndefined();
      expect(run).not.toHaveBeenCalled();
      vi.setSystemTime(START + STALE_AFTER_MS);
      const recovered = await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS, workerId: "rescuer" });
      expect(recovered?.id).toBe(queued.id);
      expect(recovered?.status).toBe("succeeded");
      expect(recovered?.output?.content).toBe("Echo: orphaned work");
      expect(recovered?.metadata?.recoveredByWorkerId).toBe("rescuer");
      expect(recovered?.checkpoints.filter((checkpoint) => checkpoint.reason === RECOVERED)).toHaveLength(1);
      expect(await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS })).toBeUndefined();
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("skips an active old claim and recovers the next stale record", async () => {
      const { store, owner, rescuer, run } = await fixture(backend);
      const active = await owner.submit(agent, { input: "still active" });
      await owner.claim(active.id);
      vi.setSystemTime(START + 1);
      const orphan = await owner.submit(agent, { input: "abandoned" });
      await owner.claim(orphan.id);
      vi.setSystemTime(START + 60_000);
      const live = await store.update(active.id, { metadata: { completedSteps: 2 } });

      const recovered = await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS });
      expect(recovered?.id).toBe(orphan.id);
      expect(recovered?.status).toBe("succeeded");
      expect(await store.get(active.id)).toEqual(live);
      expect(run).toHaveBeenCalledTimes(1);
    });
  });
}

describe("stale timestamp fallback and opt-in recovery", () => {
  it("does not recover when recovery is not configured", async () => {
    const { store, owner, rescuer, run } = await fixture("memory");
    const queued = await owner.submit(agent, { input: "no recovery" });
    const claimed = await owner.claim(queued.id);
    vi.setSystemTime(START + 60_000);
    expect(await rescuer.dispatchNext()).toBeUndefined();
    expect(await store.get(queued.id)).toEqual(claimed);
    expect(run).not.toHaveBeenCalled();
  });

  it("uses a newer startedAt rather than an older updatedAt", async () => {
    const { store, owner, rescuer, run } = await fixture("memory");
    const queued = await owner.submit(agent, { input: "newer claim time" });
    // A store patch can carry a claim timestamp later than the store's clock.
    const claimed = await store.update(queued.id, {
      status: "running",
      startedAt: new Date(START + 60_000).toISOString()
    });
    vi.setSystemTime(START + 60_001);
    expect(await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS })).toBeUndefined();
    expect(await store.get(queued.id)).toEqual(claimed);
    expect(run).not.toHaveBeenCalled();
  });

  for (const updatedAt of [undefined, "invalid-timestamp"]) {
    it(`falls back to startedAt for a persisted record with updatedAt=${String(updatedAt)}`, async () => {
      const { storePath, owner, rescuer, run } = await fixture("file");
      const queued = await owner.submit(agent, { input: "legacy record" });
      const claimed = await owner.claim(queued.id);
      // The file reader accepts legacy records without a usable updatedAt field.
      await writeStoreFile(storePath, JSON.stringify([{ ...claimed, updatedAt }]));
      vi.setSystemTime(START + STALE_AFTER_MS);
      const recovered = await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS });
      expect(recovered?.id).toBe(queued.id);
      expect(recovered?.status).toBe("succeeded");
      expect(run).toHaveBeenCalledTimes(1);
    });
  }

  it("uses updatedAt when startedAt is absent", async () => {
    const { store, owner, rescuer, run } = await fixture("memory");
    const queued = await owner.submit(agent, { input: "no start timestamp" });
    await store.update(queued.id, { status: "running" });
    vi.setSystemTime(START + STALE_AFTER_MS);
    const recovered = await rescuer.dispatchNext({ recoverStaleAfterMs: STALE_AFTER_MS });
    expect(recovered?.id).toBe(queued.id);
    expect(recovered?.status).toBe("succeeded");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
