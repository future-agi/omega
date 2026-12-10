// LangGraph's crons names on the server's own fields: search and count `enabled` (the inverse of `paused`),
// sortBy `next_run_date` (sent as nextRunAt) and update `enabled` (sent as paused).
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient } from "./index.js";
import type { RemoteCron } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const SEARCH = "/studio/v1/crons/search";
const COUNT = "/studio/v1/crons/count";
const CRON = "/studio/v1/crons/c%2F1";

// Keep these contracts compilable against a client that lacks the new names.
interface Filter {
  readonly entry?: string;
  readonly threadId?: string | null;
  readonly paused?: boolean;
  readonly enabled?: boolean;
  readonly sortBy?: string;
  readonly sortOrder?: "asc" | "desc";
  readonly limit?: number;
  readonly offset?: number;
}
type Client = RemoteAgentClient & {
  readonly crons: {
    search(filter?: Filter): Promise<readonly RemoteCron[]>;
    count(filter?: Filter): Promise<number>;
    update(cronId: string, patch: Record<string, unknown>): Promise<RemoteCron>;
  };
};

interface Call { readonly method: string; readonly url: string; readonly body: unknown }

function recorder(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const text = init?.body;
    const call = { method: init?.method ?? "GET", url: String(input), body: typeof text === "string" ? JSON.parse(text) as unknown : text };
    calls.push(call);
    return answer(call);
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) as Client };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

const VIEW = {
  id: "c/1", schedule: "@daily", timezone: "UTC", entry: "greet", threadId: null, paused: false, nextRunAt: null,
  lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: "2026-11-12T10:00:30.000Z", createdBy: "sha256:0123456789ab"
};
const page = (crons: readonly unknown[]) => json(200, { crons, total: crons.length });

describe("crons.search and crons.count take enabled as the inverse of paused", () => {
  it("search sends enabled: true as paused: false and enabled: false as paused: true", async () => {
    const { calls, client } = recorder(() => page([VIEW]));
    expect(await client.crons.search({ enabled: true })).toEqual([VIEW]);
    await client.crons.search({ enabled: false, entry: "greet" });
    expect(calls.map(call => [call.method, call.url, call.body])).toEqual([
      ["POST", BASE + SEARCH, { paused: false, limit: 10, offset: 0 }],
      ["POST", BASE + SEARCH, { entry: "greet", paused: true, limit: 10, offset: 0 }]
    ]);
  });

  it("count sends enabled as paused on the count route", async () => {
    const { calls, client } = recorder(() => json(200, { count: 3 }));
    expect(await client.crons.count({ enabled: true })).toBe(3);
    expect(await client.crons.count({ enabled: false, threadId: "t/1" })).toBe(3);
    expect(calls.map(call => [call.method, call.url, call.body])).toEqual([
      ["POST", BASE + COUNT, { paused: false }],
      ["POST", BASE + COUNT, { threadId: "t/1", paused: true }]
    ]);
  });

  it("keeps enabled with threadId null, which pages the search route", async () => {
    const { calls, client } = recorder(() => page([VIEW]));
    expect(await client.crons.count({ enabled: true, threadId: null })).toBe(1);
    expect(calls[0]?.body).toEqual({ paused: false, sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 0 });
  });

  it("an undefined enabled sends no paused filter", async () => {
    const { calls, client } = recorder(() => page([]));
    await client.crons.search({ enabled: undefined });
    expect(calls[0]?.body).toEqual({ limit: 10, offset: 0 });
  });

  it("refuses a non-boolean enabled, or enabled with paused, before any request", async () => {
    const { calls, client } = recorder(() => page([]));
    for (const filter of [{ enabled: 1 }, { enabled: "true" }, { enabled: null }, { enabled: true, paused: false }, { enabled: true, paused: true }]) {
      const search = await refusal(client.crons.search(filter as unknown as Filter));
      expect(search.code).toBe("invalid_request");
      const count = await refusal(client.crons.count(filter as unknown as Filter));
      expect(count.code).toBe("invalid_request");
    }
    expect((await refusal(client.crons.search({ enabled: true, paused: false }))).message).toMatch(/paused or enabled, not both/);
    expect(calls).toEqual([]);
  });
});

describe("crons.search sorts by LangGraph's next_run_date", () => {
  it("sends next_run_date as nextRunAt", async () => {
    const { calls, client } = recorder(() => page([VIEW]));
    await client.crons.search({ sortBy: "next_run_date", sortOrder: "asc" });
    expect(calls[0]?.body).toEqual({ sortBy: "nextRunAt", sortOrder: "asc", limit: 10, offset: 0 });
  });

  it("still refuses a sort the server lacks, naming next_run_date among the choices", async () => {
    const { calls, client } = recorder(() => page([]));
    for (const sortBy of ["cron_id", "updated_at", "end_time", "nextRunDate"]) {
      const error = await refusal(client.crons.search({ sortBy }));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("next_run_date");
    }
    expect(calls).toEqual([]);
  });
});

describe("crons.update takes enabled as the inverse of paused", () => {
  it("sends enabled: false as paused: true and enabled: true as paused: false", async () => {
    const { calls, client } = recorder(() => json(200, VIEW));
    expect(await client.crons.update("c/1", { enabled: false })).toEqual(VIEW);
    await client.crons.update("c/1", { enabled: true, schedule: "0 9 * * *" });
    expect(calls.map(call => [call.method, call.url, call.body])).toEqual([
      ["PATCH", BASE + CRON, { paused: true }],
      ["PATCH", BASE + CRON, { paused: false, schedule: "0 9 * * *" }]
    ]);
  });

  it("refuses a non-boolean enabled, or enabled with paused, before any request", async () => {
    const { calls, client } = recorder(() => json(200, VIEW));
    for (const patch of [{ enabled: "yes" }, { enabled: null }, { enabled: 0 }, { enabled: true, paused: false }]) {
      expect((await refusal(client.crons.update("c/1", patch))).code).toBe("invalid_request");
    }
    expect((await refusal(client.crons.update("c/1", { enabled: false, paused: true }))).message).toMatch(/paused or enabled, not both/);
    expect(calls).toEqual([]);
  });
});

describe("enabled is read once, as an own field", () => {
  const getter = (value: boolean) => {
    const counter = { reads: 0 };
    const object = Object.defineProperty({}, "enabled", { enumerable: true, get: () => { counter.reads += 1; return value; } });
    return { counter, object };
  };

  it("on an update patch and on a search filter", async () => {
    const { calls, client } = recorder((call) => call.method === "PATCH" ? json(200, VIEW) : page([]));
    const patch = getter(false);
    await client.crons.update("c/1", patch.object);
    expect(patch.counter.reads).toBe(1);
    const filter = getter(true);
    await client.crons.search(filter.object as Filter);
    expect(filter.counter.reads).toBe(1);
    expect(calls.map(call => call.body)).toEqual([{ paused: true }, { paused: false, limit: 10, offset: 0 }]);
  });

  it("ignores an inherited enabled", async () => {
    const { calls, client } = recorder(() => page([]));
    await client.crons.search(Object.create({ enabled: false }) as Filter);
    expect(calls[0]?.body).toEqual({ limit: 10, offset: 0 });
  });
});
