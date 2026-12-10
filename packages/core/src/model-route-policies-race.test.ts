import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileModelRoutePolicyStore,
  createModelRouteOptimizationRecommendation,
  planModelRoutePolicyApplication,
  traceEvent,
  type ModelRoutePolicyCreateInput,
  type ModelRoutePolicyRecord
} from "./index.js";

// Two turns fall back from cheap-text to vision-stable and one goes straight there: enough routed
// evidence for an application-ready recommendation (the events of routeTraceEvents() in
// model-route-policies.test.ts).
function routeTraceEvents() {
  const traceId = "trace_model_route_policy_race";
  const runId = "run_model_route_policy_race";
  return [0, 1, 2].flatMap((turn) => {
    const fallback = turn < 2;
    const providers = fallback ? ["cheap-text", "vision-stable"] : ["vision-stable"];
    return [
      traceEvent(traceId, runId, "model.requested", {
        model: "adaptive-model",
        providerId: "adaptive-model",
        turn,
        requiredModalities: fallback ? ["text"] : ["text", "image"]
      }),
      traceEvent(traceId, runId, "model.responded", {
        turn,
        hasToolCalls: false,
        hasHandoff: false,
        modelRouter: {
          routerId: "adaptive-model",
          providerId: "vision-stable",
          policyId: "ordered",
          candidateProviderIds: providers,
          rankedProviderIds: providers,
          attempt: fallback ? 2 : 1,
          fallbackFailures: fallback ? ["cheap-text: unavailable"] : []
        }
      })
    ];
  });
}

const recommendation = createModelRouteOptimizationRecommendation(routeTraceEvents(), {
  routerId: "adaptive-model",
  maxFallbackRate: 0.2
});

/** A save input; a distinct policy id gives a distinct record id. */
function policyInput(policyId: string): ModelRoutePolicyCreateInput {
  const plan = planModelRoutePolicyApplication({ recommendation, policyId, status: "accepted", reviewerId: "lead" });
  if (plan.createInput === undefined) {
    throw new Error(`route policy fixture is not application-ready: ${plan.reasons.join("; ")}`);
  }
  return plan.createInput;
}

function policyIds(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, n) => `${prefix}-${n}`);
}

function fulfilledIds(results: readonly PromiseSettledResult<ModelRoutePolicyRecord>[]): string[] {
  return results.flatMap((result) => (result.status === "fulfilled" ? [result.value.id] : []));
}

async function withStoreFile(run: (storePath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-route-policy-race-"));
  try {
    await run(path.join(dir, "model-route-policies.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * What a fresh instance (another process) finds: acknowledged ids missing from the file, writes that
 * were refused, and a read error (a torn file) returned rather than thrown, so each shows up in the
 * assertion.
 */
async function lossReport(
  storePath: string,
  acknowledged: readonly string[],
  results: readonly PromiseSettledResult<unknown>[] = []
): Promise<{ readonly readError: string | undefined; readonly rejected: string[]; readonly missing: string[] }> {
  const rejected = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
  try {
    const persisted = new Set((await new FileModelRoutePolicyStore(storePath).list()).map((record) => record.id));
    return { readError: undefined, rejected, missing: acknowledged.filter((id) => !persisted.has(id)) };
  } catch (error) {
    return { readError: error instanceof Error ? error.message : String(error), rejected, missing: [...acknowledged] };
  }
}

const NO_LOSS = { readError: undefined, rejected: [], missing: [] };

describe("FileModelRoutePolicyStore beside parallel readers and writers", () => {
  it("keeps every acknowledged save while unlocked readers poll the same instance", async () => {
    await withStoreFile(async (storePath) => {
      const seed = await new FileModelRoutePolicyStore(storePath).save(policyInput("race-seed"));
      const store = new FileModelRoutePolicyStore(storePath);
      const acknowledged = [seed.id];
      let stop = false;
      // The first save and the readers' first reads all start before this instance has read the file.
      const writes = (async () => {
        for (const policyId of policyIds("race-poll", 30)) {
          acknowledged.push((await store.save(policyInput(policyId))).id);
        }
      })();
      const readers = Array.from({ length: 4 }, async () => {
        while (!stop) {
          await Promise.all([store.list(), store.get(seed.id), store.latest({ routerId: "adaptive-model" })]);
          // Yield to I/O: a read served without touching the file would otherwise starve the writes.
          await new Promise((resolve) => setImmediate(resolve));
        }
      });
      try {
        await writes;
      } finally {
        stop = true;
        await Promise.all(readers);
      }
      expect(acknowledged).toHaveLength(31);
      expect(await lossReport(storePath, acknowledged)).toEqual(NO_LOSS);
    });
  }, 30_000);

  it("keeps every acknowledged write from two instances on one file (two processes)", async () => {
    await withStoreFile(async (storePath) => {
      const seed = await new FileModelRoutePolicyStore(storePath).save(policyInput("race-seed"));
      const first = new FileModelRoutePolicyStore(storePath);
      const second = new FileModelRoutePolicyStore(storePath);
      const results = await Promise.allSettled([
        ...policyIds("race-first", 15).map((policyId) => first.save(policyInput(policyId))),
        ...policyIds("race-second", 15).map((policyId) => second.save(policyInput(policyId))),
        second.retire(seed.id, { reviewerId: "lead", reviewNotes: "Retired beside parallel saves." })
      ]);
      expect(await lossReport(storePath, [seed.id, ...fulfilledIds(results)], results)).toEqual(NO_LOSS);
      const reopened = new FileModelRoutePolicyStore(storePath);
      expect(await reopened.list()).toHaveLength(31);
      expect((await reopened.get(seed.id))?.status).toBe("retired");
    });
  }, 30_000);

  it("keeps every acknowledged write made concurrently on one instance", async () => {
    await withStoreFile(async (storePath) => {
      const seed = await new FileModelRoutePolicyStore(storePath).save(policyInput("race-seed"));
      const store = new FileModelRoutePolicyStore(storePath);
      const results = await Promise.allSettled([
        ...policyIds("race-one-a", 15).map((policyId) => store.save(policyInput(policyId))),
        ...policyIds("race-one-b", 15).map((policyId) => store.save(policyInput(policyId)))
      ]);
      expect(await lossReport(storePath, [seed.id, ...fulfilledIds(results)], results)).toEqual(NO_LOSS);
      expect(await new FileModelRoutePolicyStore(storePath).list()).toHaveLength(31);
    });
  }, 30_000);
});
