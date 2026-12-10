import { afterEach, describe, expect, it } from "vitest";
import type { MemoryStore } from "@omega/memory";
import { DurableRunController, InMemoryDurableRunStore, OmegaRuntime, type AgentSpec, type JsonObject } from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import {
  InMemoryAgentReleaseOnlineEvalWorkerRunStore,
  runAgentReleaseOnlineEvalWorkerCycle,
  type AgentReleaseOnlineEvalWorkerCycleOptions
} from "./online-eval-worker.js";
import {
  InMemoryAppProofBundleDriftWorkerRunStore,
  runAppProofBundleDriftWorkerCycle,
  type AppProofBundleDriftWorkerCycleOptions
} from "./app-proof-drift-worker.js";
import {
  InMemoryModelRoutePolicyDriftWorkerRunStore,
  runModelRoutePolicyDriftWorkerCycle,
  type ModelRoutePolicyDriftWorkerCycleOptions
} from "./model-route-drift-worker.js";
import { runOmegaDurableTaskEpoch } from "./durable-task.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { putLearnedMemory } from "./runtime-memory-write-screen.js";

// Core masks a registered credential value in error text before a durable run, a worker run record, a durable-task
// journal record or a memory.write.rejected event stores or emits it; text with no known value is stored as given.
// The key is assembled at runtime and registered as a known value. Synthetic in-process fixtures only: no endpoint is contacted.

const KEY = ["omtk", "maskbatch", "runtime", String(7_340_219_853)].join("-");
const MASKED = "[redacted]";
const NOW = "2026-05-25T00:00:00.000Z";

const withKey = (prefix: string, suffix: string): string => `${prefix} ${KEY} ${suffix}`;
const withMask = (prefix: string, suffix: string): string => `${prefix} ${MASKED} ${suffix}`;

afterEach(() => { resetKnownSecretValuesSourcesForTests(); });

/** Registers the runtime-built key as a known credential value for the current case. */
function registerKey(): void {
  registerKnownSecretValuesSource(() => [KEY]);
}

/** An options object whose first read inside the cycle's try block throws `message`. */
function throwingOn<T extends object>(base: object, key: string, message: string): T {
  return Object.defineProperty({ ...base }, key, { enumerable: true, get(): never { throw new Error(message); } }) as T;
}

describe("known keys in batch-1 stored and emitted error text are masked", () => {
  const agent: AgentSpec = { id: "maskbatch-agent", name: "Mask batch", model: "maskbatch-model", instructions: "Answer.", memory: false };

  async function failedRun(text: string): Promise<{ readonly returned: JsonObject; readonly stored: JsonObject; readonly event: JsonObject | undefined }> {
    const trace = new InMemoryTraceSink();
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({ runtime: new OmegaRuntime(), store, trace });
    const queued = await runs.submit(agent, { input: "hello" });
    const returned = await runs.fail(queued.id, text);
    const stored = await store.get(queued.id);
    const event = trace.events.find((item) => item.kind === "run.failed");
    return { returned: returned as unknown as JsonObject, stored: stored as unknown as JsonObject, event: event?.data };
  }

  it("masks a key that DurableRunController.fail receives, on the stored run and on run.failed", async () => {
    registerKey();
    const plain = await failedRun("the warehouse API timed out");
    expect(plain.stored.error).toBe("the warehouse API timed out");
    expect(plain.event?.error).toBe("the warehouse API timed out");

    const keyed = await failedRun(withKey("warehouse refused", "as a credential"));
    expect(keyed.stored.status).toBe("failed");
    expect(keyed.stored.error).toBe(withMask("warehouse refused", "as a credential"));
    expect(keyed.returned.error).toBe(withMask("warehouse refused", "as a credential"));
    expect(keyed.event?.error).toBe(withMask("warehouse refused", "as a credential"));
    expect(JSON.stringify(keyed)).not.toContain(KEY);
  });

  it("masks a key in a failed online eval worker cycle's run record error and summary error", async () => {
    registerKey();
    const cycle = async (message: string) => {
      const runStore = new InMemoryAgentReleaseOnlineEvalWorkerRunStore();
      const options = throwingOn<AgentReleaseOnlineEvalWorkerCycleOptions>(
        { schedule: { id: "maskbatch-online", intervalMs: 60_000 }, observations: [], runStore, now: NOW }, "releases", message
      );
      const record = await runAgentReleaseOnlineEvalWorkerCycle(options);
      return { record, stored: await runStore.listRuns({ scheduleId: "maskbatch-online" }) };
    };
    const plain = await cycle("release registry timed out");
    expect(plain.record.status).toBe("failed");
    expect(plain.record.error).toBe("release registry timed out");
    expect(plain.record.summary.error).toBe("release registry timed out");

    const keyed = await cycle(withKey("release registry refused", "for this schedule"));
    expect(keyed.record.status).toBe("failed");
    expect(keyed.record.error).toBe(withMask("release registry refused", "for this schedule"));
    expect(keyed.record.summary.error).toBe(withMask("release registry refused", "for this schedule"));
    expect(keyed.stored).toHaveLength(1);
    expect(JSON.stringify(keyed)).not.toContain(KEY);
  });

  it("masks a key in a failed app proof drift worker cycle's run record error and summary error", async () => {
    registerKey();
    const cycle = async (message: string) => {
      const runStore = new InMemoryAppProofBundleDriftWorkerRunStore();
      const options = throwingOn<AppProofBundleDriftWorkerCycleOptions>(
        { schedule: { id: "maskbatch-proof", intervalMs: 60_000 }, runStore, now: NOW }, "records", message
      );
      const record = await runAppProofBundleDriftWorkerCycle(options);
      return { record, stored: await runStore.listRuns({ scheduleId: "maskbatch-proof" }) };
    };
    const plain = await cycle("proof registry timed out");
    expect(plain.record.status).toBe("failed");
    expect(plain.record.error).toBe("proof registry timed out");
    expect(plain.record.summary.error).toBe("proof registry timed out");

    const keyed = await cycle(withKey("proof registry refused", "for this bundle"));
    expect(keyed.record.status).toBe("failed");
    expect(keyed.record.error).toBe(withMask("proof registry refused", "for this bundle"));
    expect(keyed.record.summary.error).toBe(withMask("proof registry refused", "for this bundle"));
    expect(keyed.stored).toHaveLength(1);
    expect(JSON.stringify(keyed)).not.toContain(KEY);
  });

  it("masks a key in a failed model route drift worker cycle's run record error and summary error", async () => {
    registerKey();
    const cycle = async (message: string) => {
      const runStore = new InMemoryModelRoutePolicyDriftWorkerRunStore();
      const options = throwingOn<ModelRoutePolicyDriftWorkerCycleOptions>(
        { schedule: { id: "maskbatch-route", intervalMs: 60_000 }, events: [], runStore, now: NOW }, "policies", message
      );
      const record = await runModelRoutePolicyDriftWorkerCycle(options);
      return { record, stored: await runStore.listRuns({ scheduleId: "maskbatch-route" }) };
    };
    const plain = await cycle("route policy store timed out");
    expect(plain.record.status).toBe("failed");
    expect(plain.record.error).toBe("route policy store timed out");
    expect(plain.record.summary.error).toBe("route policy store timed out");

    const keyed = await cycle(withKey("route policy store refused", "for this router"));
    expect(keyed.record.status).toBe("failed");
    expect(keyed.record.error).toBe(withMask("route policy store refused", "for this router"));
    expect(keyed.record.summary.error).toBe(withMask("route policy store refused", "for this router"));
    expect(keyed.stored).toHaveLength(1);
    expect(JSON.stringify(keyed)).not.toContain(KEY);
  });

  it("masks a key in a durable task step's caught error text on the failed step journal record", async () => {
    registerKey();
    const epoch = async (message: string) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const raised = new Error(message);
      const receipt = await runOmegaDurableTaskEpoch({
        taskId: "maskbatch-task",
        epochId: "epoch-1",
        journal,
        at: NOW,
        steps: [{ stepId: "call-provider", stepKind: "activity", handler: () => { throw raised; } }]
      });
      const records = await journal.list({ taskId: "maskbatch-task" });
      return { receipt, records, raised };
    };
    const plain = await epoch("provider call timed out");
    expect(plain.receipt.status).toBe("failed");
    expect(plain.records.map((record) => record.error)).toEqual(["provider call timed out"]);

    const keyed = await epoch(withKey("provider refused", "in the body"));
    expect(keyed.receipt.status).toBe("failed");
    expect(keyed.records.map((record) => [record.status, record.error])).toEqual([["failed", withMask("provider refused", "in the body")]]);
    expect(JSON.stringify({ receipt: keyed.receipt, records: keyed.records })).not.toContain(KEY);
    expect(keyed.raised.message).toBe(withKey("provider refused", "in the body"));
  });

  it("masks a key in a MEMORY_WRITE_BLOCKED refusal's reason on memory.write.rejected", async () => {
    registerKey();
    const rejected = async (message: string) => {
      const trace = new InMemoryTraceSink();
      const refusal = Object.assign(new Error(message), { code: "MEMORY_WRITE_BLOCKED", blockedBy: ["secret"] });
      const memory = { async put(): Promise<never> { throw refusal; } } as unknown as MemoryStore;
      const stored = await putLearnedMemory(
        memory,
        { scope: "session", sessionId: "maskbatch-session", content: "a learned note", tags: ["maskbatch"], importance: 0.5 },
        { sink: trace, traceId: "maskbatch-trace", runId: "maskbatch-run" }
      );
      return { stored, events: trace.events.filter((event) => event.kind === "memory.write.rejected"), refusal };
    };
    const plain = await rejected("memory write gate refused the record");
    expect(plain.stored).toBeUndefined();
    expect(plain.events.map((event) => event.data.reason)).toEqual(["memory write gate refused the record"]);

    const keyed = await rejected(withKey("memory write gate refused", "in the content"));
    expect(keyed.stored).toBeUndefined();
    expect(keyed.events.map((event) => event.data.reason)).toEqual([withMask("memory write gate refused", "in the content")]);
    expect(JSON.stringify(keyed.events)).not.toContain(KEY);
    expect(keyed.refusal.message).toBe(withKey("memory write gate refused", "in the content"));
  });
});
