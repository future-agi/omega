import { describe, expect, it, vi } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteRunListItem, RemoteRuns, RemoteRunStatus } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const STATUSES: readonly RemoteRunStatus[] = ["succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued"];
const RUNS: readonly RemoteRunListItem[] = Array.from({ length: 26 }, (_, index) => ({
  id: `r${index}`, workflowId: "echo", status: index % 2 === 0 ? "failed" : "succeeded",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  lastCheckpointId: null, threadId: "t /?&#é", entryId: "echo"
}));
const ANSWER = { runs: RUNS, total: 26, limit: 500, nextOffset: null, extra: { preserved: true } };
const THREAD_PATH = "/studio/v1/threads/t%20%2F%3F%26%23%C3%A9/runs";
const SCOPES: readonly { readonly threadId?: string }[] = [{}, { threadId: "t /?&#é" }];

// Keep runtime contracts compilable against the earlier, threadId-only signature.
// This structurally compatible argument lets failures describe behavior, not excess-property errors.
type ListOptions = { readonly threadId?: string; readonly status?: RemoteRunStatus; readonly limit?: number; readonly offset?: number };
const list = (runs: RemoteRuns, options: ListOptions) => runs.list(options);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function setup(answer: () => Response = () => json(ANSWER)) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, init });
    return answer();
  } });
  const assertReads = (paths: readonly string[]) => {
    expect(calls).toHaveLength(paths.length);
    for (const [index, path] of paths.entries()) {
      const call = calls[index]!;
      expect(call.url).toBe(BASE + path);
      expect(call.init?.method).toBe("GET");
      expect(call.init?.body).toBeUndefined();
      expect(Object.fromEntries(new Headers(call.init?.headers))).toEqual({
        accept: "application/json", authorization: `Bearer ${TOKEN}`
      });
      expect(call.init?.credentials).toBe("omit");
      expect(call.init?.redirect).toBe("manual");
    }
  };
  return { client, calls, assertReads };
}

async function refusal(promise: Promise<unknown>, status: number | null, code: string) {
  await expect(promise).rejects.toBeInstanceOf(RemoteAgentError);
  await expect(promise).rejects.toMatchObject({ status, code });
}

describe("runs.list filtering and paging", () => {
  it("keeps the complete response and original routes when no new option is supplied", async () => {
    const { client, assertReads } = setup();
    expect(await client.runs.list()).toEqual(ANSWER);
    expect(await client.runs.list({})).toEqual(ANSWER);
    expect(await client.runs.list({ threadId: "t /?&#é" })).toEqual(ANSWER);
    expect(await list(client.runs, { status: undefined, limit: undefined, offset: undefined } as unknown as ListOptions)).toEqual(ANSWER);
    assertReads(["/studio/v1/runs", "/studio/v1/runs", THREAD_PATH, "/studio/v1/runs"]);
  });

  it("does not add response validation to the legacy call", async () => {
    for (const value of [null, {}, [], { runs: null }]) {
      const { client, assertReads } = setup(() => json(value));
      expect(await client.runs.list()).toEqual(value);
      expect(await client.runs.list({ threadId: "t /?&#é" })).toEqual(value);
      assertReads(["/studio/v1/runs", THREAD_PATH]);
    }
  });

  it("sends the list options without changing them in either scope", async () => {
    for (const scope of SCOPES) {
      const page = { ...ANSWER, runs: [RUNS[2], RUNS[4]], total: 13, nextOffset: 3 };
      const { client, assertReads } = setup(() => json(page));
      const options = Object.freeze({ ...scope, status: "failed" as const, limit: 2, offset: 1 });
      expect(await list(client.runs, options)).toEqual(page);
      expect(options).toEqual({ ...scope, status: "failed", limit: 2, offset: 1 });
      assertReads([("threadId" in scope ? THREAD_PATH : "/studio/v1/runs") + "?status=failed&limit=2&offset=1"]);
    }
  });

  it("defaults limit to ten and offset to zero only when any new option is set", async () => {
    const cases: Array<[ListOptions, string]> = [
      [{ status: "failed" }, "status=failed&limit=10&offset=0"],
      [{ offset: 0 }, "limit=10&offset=0"],
      [{ offset: 3 }, "limit=10&offset=3"],
      [{ limit: 1 }, "limit=1&offset=0"],
      [{ limit: 1000 }, "limit=1000&offset=0"],
      [{ limit: 2, offset: 25 }, "limit=2&offset=25"],
      [{ offset: 26 }, "limit=10&offset=26"],
      [{ offset: Number.MAX_SAFE_INTEGER }, `limit=10&offset=${Number.MAX_SAFE_INTEGER}`],
      [{ status: "queued" }, "status=queued&limit=10&offset=0"]
    ];
    const { client, assertReads } = setup();
    for (const [options] of cases) expect(await list(client.runs, options)).toEqual(ANSWER);
    assertReads(cases.map(([, query]) => `/studio/v1/runs?${query}`));
  });

  it("accepts every native run status, preserving server order and the list envelope", async () => {
    const runs = STATUSES.map((status, index) => ({ ...RUNS[0]!, id: `status-${index}`, status }));
    const { client, assertReads } = setup(() => json({ runs, extra: "unchanged" }));
    for (const status of STATUSES) {
      expect(await list(client.runs, { status })).toEqual({ runs, extra: "unchanged" });
    }
    assertReads(STATUSES.map(status => `/studio/v1/runs?status=${status}&limit=10&offset=0`));
  });

  it("returns an empty page for an empty server list", async () => {
    const { client, assertReads } = setup(() => json({ runs: [], extra: "unchanged" }));
    expect(await list(client.runs, { status: "failed", offset: 3 })).toEqual({ runs: [], extra: "unchanged" });
    assertReads(["/studio/v1/runs?status=failed&limit=10&offset=3"]);
  });

  it("refuses invalid status and pagination values before any request", async () => {
    const cases: Array<Record<string, unknown>> = [
      ...["", "all", "timeout", "Failed", "failed ", 1, true, false, null, [], {}, new String("failed")].map((status) => ({ status })),
      ...[0, -1, 1001, 1.5, NaN, Infinity, -Infinity, "10", true, false, null, [], {}].map((limit) => ({ limit })),
      ...[-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "0", true, false, null, [], {}].map((offset) => ({ offset }))
    ];
    const { client, calls } = setup();
    for (const scope of SCOPES) {
      for (const options of cases) {
        await refusal(list(client.runs, { ...scope, ...options } as ListOptions), null, "invalid_request");
        expect(calls).toHaveLength(0);
      }
    }
  });

  it("refuses a missing or non-array own runs field when filtering or paging", async () => {
    const bodies = [null, [], 7, "runs", {}, { __proto__: null }, { ["__proto__"]: { runs: [] } },
      ...[null, {}, "runs", 7, false].map((runs) => ({ runs }))];
    for (const body of bodies) {
      const { client, assertReads } = setup(() => json(body));
      for (const options of [{ status: "failed" as const }, { limit: 1 }, { offset: 0 }]) {
        await refusal(list(client.runs, options), null, "invalid_response");
      }
      assertReads(["/studio/v1/runs?status=failed&limit=10&offset=0", "/studio/v1/runs?limit=1&offset=0", "/studio/v1/runs?limit=10&offset=0"]);
    }
  });

  it("checks an own runs field, ignores inherited options and preserves the parsed page", async () => {
    const { client, assertReads } = setup();
    const inheritedList = Object.create({ runs: RUNS }) as object;
    const parse = vi.spyOn(JSON, "parse").mockReturnValueOnce(inheritedList);
    try {
      const inheritedOptions = Object.create({ status: "failed", threadId: "t1", offset: 3 }) as ListOptions;
      await refusal(list(client.runs, Object.assign(inheritedOptions, { limit: 1 })), null, "invalid_response");
      const inheritedStatus = Object.freeze(Object.assign(Object.create({ status: "failed" }) as object, { id: "inherited" }));
      const ownRun = Object.freeze({ ...RUNS[0]! });
      const source = Object.freeze({ runs: Object.freeze([inheritedStatus, ownRun]), extra: "unchanged" });
      parse.mockReturnValueOnce(source);
      expect(await list(client.runs, { status: "failed" })).toBe(source);
      expect(source.runs).toEqual([inheritedStatus, ownRun]);
    } finally {
      parse.mockRestore();
    }
    assertReads(["/studio/v1/runs?limit=1&offset=0", "/studio/v1/runs?status=failed&limit=10&offset=0"]);
  });

  it("preserves server refusal status, code and details without retrying, including 503", async () => {
    for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"], [404, "thread_not_found"], [422, "invalid_filter"], [503, "temporarily_unavailable"]] as const) {
      for (const scope of SCOPES) {
        let count = 0;
        const { client, assertReads } = setup(() => count++ === 0
          ? json({ error: { code, message: "List refused.", details: { reason: "test" } } }, status) : json(ANSWER));
        const promise = list(client.runs, { ...scope, status: "failed", limit: 2, offset: 1 });
        await refusal(promise, status, code);
        await expect(promise).rejects.toMatchObject({ details: { reason: "test" } });
        // A 401 is answered with the client's own guidance about the token instead of the server's text.
        await expect(promise).rejects.toThrow(status === 401 ? "Pass the bearer token" : "List refused.");
        assertReads([("threadId" in scope ? THREAD_PATH : "/studio/v1/runs") + "?status=failed&limit=2&offset=1"]);
      }
    }
  });

  it("preserves invalid JSON errors without retrying", async () => {
    const { client, assertReads } = setup(() => new Response("not JSON", { status: 200 }));
    await refusal(list(client.runs, { limit: 1 }), 200, "invalid_response");
    assertReads(["/studio/v1/runs?limit=1&offset=0"]);
  });
});

describe("a run list item's project", () => {
  it("is typed as an optional project id and read through unchanged", async () => {
    const tagged: RemoteRunListItem = { ...RUNS[0]!, project: "project_1" }, untagged: RemoteRunListItem = { ...RUNS[1]!, project: null };
    const { client } = setup(() => json({ runs: [tagged, untagged, RUNS[2]!], total: 3, limit: 500, nextOffset: null }));
    const page = await client.runs.list({});
    expect(page.runs.map((run) => run.project)).toEqual(["project_1", null, undefined]);
  });
});
