// crons.search and crons.count refuse a filter or options key they do not read, before any request, so a filter the
// client would drop (such as LangGraph's assistantId) cannot widen the call to every cron.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

type Loose = (filter?: unknown, options?: unknown) => Promise<unknown>;

function recorder() {
  const calls: string[] = [];
  const fetch = async (input: string): Promise<Response> => {
    calls.push(String(input));
    return new Response(JSON.stringify({ crons: [], total: 0, count: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client: RemoteAgentClient = connect(BASE, { token: TOKEN, fetch });
  return { calls, search: client.crons.search as unknown as Loose, count: client.crons.count as unknown as Loose };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("crons.search and crons.count refuse keys they do not read", () => {
  it("refuses assistant_id as an unknown key (the filter is assistantId), naming the keys it takes", async () => {
    const { calls, search, count } = recorder();
    for (const method of [search, count]) {
      const error = await refusal(method({ assistant_id: "asst-1" }));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("assistantId");
    }
    expect(calls).toEqual([]);
  });

  it("refuses any other unknown filter key, naming the keys it takes", async () => {
    const { calls, search, count } = recorder();
    for (const key of ["thread_id", "sort_by", "signal"]) {
      const searched = await refusal(search({ [key]: "x" }));
      expect(searched.code).toBe("invalid_request");
      expect(searched.message).toContain("entry, threadId, paused, enabled, metadata, assistantId, select, sortBy, sortOrder, limit, offset");
      const counted = await refusal(count({ [key]: "x" }));
      expect(counted.code).toBe("invalid_request");
      expect(counted.message).toContain("entry, threadId, paused, enabled, metadata, assistantId");
    }
    expect(calls).toEqual([]);
  });

  it("sends a metadata filter as an exact-match object and refuses one that is not an object", async () => {
    const bodies: unknown[] = [];
    const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ crons: [], total: 0, count: 0 }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.crons.search({ metadata: { team: "a" } } as never);
    await client.crons.count({ metadata: { team: "a" } } as never);
    expect(bodies).toEqual([{ metadata: { team: "a" }, limit: 10, offset: 0 }, { metadata: { team: "a" } }]);
    for (const bad of [["team"], "team", 1, null]) {
      expect((await refusal(client.crons.search({ metadata: bad } as never))).code).toBe("invalid_request");
    }
    expect(bodies.length).toBe(2);
  });

  it("count refuses the search-only keys", async () => {
    const { calls, count } = recorder();
    for (const key of ["sortBy", "sortOrder", "limit", "offset"]) {
      expect((await refusal(count({ [key]: key === "limit" || key === "offset" ? 1 : "asc" }))).code).toBe("invalid_request");
    }
    expect(calls).toEqual([]);
  });

  it("refuses a symbol key and an unknown key on the options object", async () => {
    const { calls, search, count } = recorder();
    expect((await refusal(search({ [Symbol("entry")]: "echo" }))).code).toBe("invalid_request");
    for (const method of [search, count]) {
      const error = await refusal(method({}, { signal: undefined, timeout: 5 }));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("signal");
    }
    expect(calls).toEqual([]);
  });

  it("still takes every key it reads", async () => {
    const { calls, search, count } = recorder();
    await search({ entry: "echo", threadId: "t", enabled: true, sortBy: "next_run_date", sortOrder: "asc", limit: 5, offset: 1 }, { signal: undefined });
    await count({ entry: "echo", threadId: "t", paused: false }, {});
    expect(calls).toEqual([`${BASE}/studio/v1/crons/search`, `${BASE}/studio/v1/crons/count`]);
  });
});
