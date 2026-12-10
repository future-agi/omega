import { describe, expect, it } from "vitest";
import { Client, connect, RemoteAgentError } from "./index.js";

function mockFetch(handler: (url: string, init: RequestInit) => { status?: number; body: unknown }) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const parsedBody = typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body: parsedBody });
    const res = handler(url, init ?? {});
    return new Response(JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: { "content-type": "application/json" }
    });
  };
  return { fetchFn, calls };
}

describe("TS SDK client.memory dreaming methods", () => {
  it("supports memory.dream, memory.scheduleDream, memory.dreamHistory, and memory.rollbackDream", async () => {
    const sampleReceipt = {
      protocol: "omega-memory-dreaming/v1",
      dreamId: "dream_101",
      status: "applied",
      dryRun: false,
      applied: true,
      reversible: true,
      trigger: "api",
      startedAt: "2026-12-03T03:00:00.000Z",
      finishedAt: "2026-12-03T03:00:01.000Z",
      durationMs: 1000,
      budget: { maxCostUsd: 0.25, maxTokens: 64000, exhausted: false },
      metrics: {
        beforeRecordCount: 12,
        afterRecordCount: 9,
        beforeTokenEstimate: 1400,
        afterTokenEstimate: 950,
        episodesMerged: 4,
        abstractionsCreated: 1,
        conflictsDetected: 1,
        conflictsResolved: 1,
        conflictsFlagged: 0,
        echoesDemoted: 1,
        reweightedRecords: 2,
        lessonsSynthesized: 1,
        recordsPruned: 3,
        decayedEvicted: 2,
        expiredPurged: 1,
        eventLogCompacted: 0,
        tokensReclaimed: 450,
        tokensUsed: 320,
        costUsd: 0.00016
      },
      phases: [],
      diff: []
    };

    const { fetchFn, calls } = mockFetch((url, init) => {
      if (url.endsWith("/os/memory/dream/run") && init.method === "POST") {
        return { body: { receipt: sampleReceipt } };
      }
      if (url.endsWith("/os/memory/dream/schedule") && init.method === "POST") {
        return {
          body: {
            running: false,
            nextCronRunAt: "2026-12-04T03:00:00.000Z",
            schedule: {
              protocol: "omega-memory-dreaming/v1",
              enabled: true,
              cron: "0 3 * * *",
              idleAfterMs: 1_800_000,
              maxCostUsd: 0.25,
              maxTokens: 64000,
              updatedAt: "2026-12-03T03:00:00.000Z"
            }
          }
        };
      }
      if (url.includes("/os/memory/dream/history") && (!init.method || init.method === "GET")) {
        return { body: { items: [sampleReceipt], total: 1, latestReceipt: sampleReceipt } };
      }
      if (url.endsWith("/os/memory/dream/dream_101/rollback") && init.method === "POST") {
        return {
          body: {
            rollback: {
              protocol: "omega-memory-dreaming/v1",
              dreamId: "dream_101",
              restored: true,
              byteExact: true,
              restoredAt: "2026-12-03T03:05:00.000Z",
              restoredRecordCount: 12,
              expectedStateSha256: "abc",
              actualStateSha256: "abc"
            }
          }
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: "not found" } } };
    });

    const client = connect("http://127.0.0.1:8080", { token: "tok_test", fetch: fetchFn });

    const receipt = await client.memory.dream({ dryRun: false, maxCostUsd: 0.25, maxTokens: 64000 });
    expect(receipt.dreamId).toBe("dream_101");
    expect(receipt.metrics.episodesMerged).toBe(4);
    expect(receipt.metrics.tokensReclaimed).toBe(450);

    const scheduleState = await client.memory.scheduleDream({
      enabled: true,
      cron: "0 3 * * *",
      idleAfterMs: 1_800_000,
      maxCostUsd: 0.25
    });
    expect(scheduleState.schedule.enabled).toBe(true);
    expect(scheduleState.schedule.cron).toBe("0 3 * * *");

    const history = await client.memory.dreamHistory({ limit: 10 });
    expect(history.total).toBe(1);
    expect(history.items[0]?.dreamId).toBe("dream_101");

    const rollback = await client.memory.rollbackDream("dream_101");
    expect(rollback.restored).toBe(true);
    expect(rollback.byteExact).toBe(true);

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /os/memory/dream/run",
      "POST /os/memory/dream/schedule",
      "GET /os/memory/dream/history",
      "POST /os/memory/dream/dream_101/rollback"
    ]);

    // Client constructor exposes the same memory resource
    const ctorClient = new Client({ apiUrl: "http://127.0.0.1:8080", apiKey: "tok_test", callerOptions: { fetch: fetchFn } });
    expect(typeof ctorClient.memory.dream).toBe("function");
    expect(typeof ctorClient.memory.scheduleDream).toBe("function");
    expect(typeof ctorClient.memory.dreamHistory).toBe("function");
    expect(typeof ctorClient.memory.rollbackDream).toBe("function");
  });

  it("validates invalid arguments client-side before sending requests", async () => {
    let called = false;
    const client = connect("http://127.0.0.1:8080", {
      token: "tok_test",
      fetch: async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }
    });

    await expect(client.memory.dream({ maxCostUsd: -1 })).rejects.toThrow(RemoteAgentError);
    await expect(client.memory.rollbackDream("   ")).rejects.toThrow(RemoteAgentError);
    expect(called).toBe(false);
  });
});
