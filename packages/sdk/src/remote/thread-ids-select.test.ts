// Thread search, list and count by thread ids, and search and list with a select of top-level thread fields.
// A fake fetch pins the exact query strings, that calls without them are unchanged, and that a malformed ids or
// select is refused before any request.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteThreadField, type RemoteThreadQuery, type RemoteThreadSearchQuery, type RemoteThreadSelectedList } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

interface Call { readonly url: string; readonly method: string; readonly body: unknown }

function recorder(answer: () => Response) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), method: init?.method ?? "GET", body: init?.body });
    return answer();
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

async function refusal(run: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await run(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

const THREAD = {
  id: "thread_1", entryId: "support", name: "Ada", metadata: { team: "a" }, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
};
const PAGE = { threads: [THREAD], total: 1, nextOffset: null };
const SELECTED = { threads: [{ id: "thread_1", name: "Ada", status: "idle" }], total: 3, nextOffset: 1 };

describe("threads.search, list and count: ids and select", () => {
  it("search sends ids and select comma-joined, and types a selected page as partial threads", async () => {
    const { calls, client } = recorder(() => json(SELECTED));
    const page: RemoteThreadSelectedList = await client.threads.search({
      ids: ["thread_1", "thread_2", "thread_1"], select: ["name", "status", "name"], metadata: { team: "a" }, limit: 1
    });
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["GET",
      `${BASE}/studio/v1/threads?metadata=%7B%22team%22%3A%22a%22%7D&ids=thread_1%2Cthread_2&select=name%2Cstatus&limit=1&offset=0`, undefined]]);
    expect(page).toEqual(SELECTED);
    const first = page.threads[0]!;
    expect([first.id, first.name, first.runCount]).toEqual(["thread_1", "Ada", undefined]);
  });

  it("list sends ids alone and select alone; count posts ids to the count route", async () => {
    const { calls, client } = recorder(() => json({ ...PAGE, total: 2, count: 2 }));
    await client.threads.list({ ids: ["a", "b"] });
    await client.threads.list({ select: ["id", "extracted", "model", "ttl"], extract: { t: "topic" } });
    expect(await client.threads.count({ ids: ["a", "b"], entry: "support" })).toBe(2);
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", `${BASE}/studio/v1/threads?ids=a%2Cb`],
      ["GET", `${BASE}/studio/v1/threads?extract=%7B%22t%22%3A%22topic%22%7D&select=id%2Cextracted%2Cmodel%2Cttl`],
      ["POST", `${BASE}/studio/v1/threads/count`]
    ]);
    expect(JSON.parse(String(calls[2]!.body))).toEqual({ entry: "support", ids: ["a", "b"] });
  });

  it("calls without ids or select send exactly what they did before", async () => {
    const { calls, client } = recorder(() => json({ ...PAGE, count: 1 }));
    await client.threads.search({ metadata: { team: "a" }, status: "idle", sortBy: "name" });
    await client.threads.list({ entry: "support", limit: 5 });
    await client.threads.count({ status: "idle" });
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", `${BASE}/studio/v1/threads?status=idle&metadata=%7B%22team%22%3A%22a%22%7D&sort=name&limit=10&offset=0`],
      ["GET", `${BASE}/studio/v1/threads?entry=support&limit=5`],
      ["POST", `${BASE}/studio/v1/threads/count`]
    ]);
    expect(JSON.parse(String(calls[2]!.body))).toEqual({ status: "idle" });
  });

  it("accepts 100 distinct ids, and 101 that are 100 once duplicates are dropped", async () => {
    const { calls, client } = recorder(() => json(PAGE));
    const hundred = Array.from({ length: 100 }, (_, index) => `t${index}`);
    await client.threads.search({ ids: hundred });
    await client.threads.list({ ids: [...hundred, "t0"] });
    expect(calls.map((call) => new URL(call.url).searchParams.get("ids"))).toEqual([hundred.join(","), hundred.join(",")]);
  });

  const many = Array.from({ length: 101 }, (_, index) => `t${index}`);
  const malformedIds: Array<[string, unknown]> = [
    ["ids as a string", "thread_1"], ["ids as an empty list", []], ["ids with an empty string", ["a", ""]],
    ["ids with a blank string", ["a", "  "]], ["ids with a number", ["a", 1]], ["ids with a comma", ["a,b"]],
    ["ids with 101 distinct entries", many], ["ids as null", null]
  ];
  const malformedSelect: Array<[string, unknown]> = [
    ["select as a string", "name"], ["select as an empty list", []], ["select with an unknown field", ["name", "bogus"]],
    ["select with a number", [1]], ["select with __proto__", ["__proto__"]], ["select as null", null]
  ];

  it.each([...malformedIds.map(([label, ids]) => [label, { ids }] as const), ...malformedSelect.map(([label, select]) => [label, { select }] as const)])(
    "search and list refuse %s with invalid_request before any request", async (_label, filter) => {
      const { calls, client } = recorder(() => json(PAGE));
      for (const run of [() => client.threads.search(filter as RemoteThreadSearchQuery), () => client.threads.list(filter as RemoteThreadQuery)]) {
        const refused = await refusal(run);
        expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
        expect(refused.message).toMatch(/ids|select/);
      }
      expect(calls).toHaveLength(0);
    });

  // A null ids leaves the filter out on count (as in the Python client); search and list still refuse it.
  it.each(malformedIds.filter(([label]) => label !== "ids as null"))("count refuses %s with invalid_request before any request", async (_label, ids) => {
    const { calls, client } = recorder(() => json(PAGE));
    const refused = await refusal(() => client.threads.count({ ids } as RemoteThreadQuery));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });

  it("count refuses select, which only a list answers, before any request", async () => {
    const { calls, client } = recorder(() => json(PAGE));
    // The public count filter type leaves select out; a caller without types is refused at runtime.
    // @ts-expect-error select is not a count filter
    const refused = await refusal(() => client.threads.count({ select: ["name"] }));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(refused.message).toMatch(/select/);
    expect(calls).toHaveLength(0);
  });

  it("select accepts each of the server's thread fields", async () => {
    const fields: readonly RemoteThreadField[] = [
      "id", "entryId", "name", "metadata", "model", "status", "runs", "runCount", "lastRunId", "lastRunStatus", "createdAt", "updatedAt", "ttl", "extracted"
    ];
    const { calls, client } = recorder(() => json(SELECTED));
    await client.threads.list({ select: fields });
    for (const field of fields) await client.threads.search({ select: [field] });
    expect(calls.map((call) => new URL(call.url).searchParams.get("select"))).toEqual([fields.join(","), ...fields]);
  });
});
