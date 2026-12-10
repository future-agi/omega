// Thread search by current state values, with `extract` reading paths from each thread's values.
// A fake fetch pins the exact query strings and that a malformed values or extract is refused before any request.
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@omega/core";
import { connect, RemoteAgentError, type RemoteThreadQuery, type RemoteThreadSearchQuery } from "./index.js";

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
  lastRunId: null, lastRunStatus: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  extracted: { topic: "refunds", stage: null }
};
const PAGE = { threads: [THREAD], total: 1, nextOffset: null };

describe("threads.search, list and count: values and extract", () => {
  it("search sends values and extract as JSON after metadata, and passes extracted through", async () => {
    const { calls, client } = recorder(() => json(PAGE));
    const page = await client.threads.search({
      metadata: { team: "a" }, values: { stage: "review", attempts: 2 }, extract: { topic: "messages.0.content", stage: "stage" },
      status: "idle", sortBy: "name", limit: 5
    });
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["GET",
      `${BASE}/studio/v1/threads?status=idle&metadata=%7B%22team%22%3A%22a%22%7D&values=%7B%22stage%22%3A%22review%22%2C%22attempts%22%3A2%7D&extract=%7B%22topic%22%3A%22messages.0.content%22%2C%22stage%22%3A%22stage%22%7D&sort=name&limit=5&offset=0`,
      undefined]]);
    const extracted: Readonly<Record<string, JsonValue | null>> | undefined = page.threads[0]!.extracted;
    expect(extracted).toEqual({ topic: "refunds", stage: null });
    expect(page).toEqual(PAGE);
  });

  it("list sends values alone, and extract alone, as JSON", async () => {
    const { calls, client } = recorder(() => json(PAGE));
    await client.threads.list({ values: { done: true } });
    await client.threads.list({ extract: { last: "messages.1" }, limit: 2 });
    expect(calls.map((call) => call.url)).toEqual([
      `${BASE}/studio/v1/threads?values=%7B%22done%22%3Atrue%7D`,
      `${BASE}/studio/v1/threads?extract=%7B%22last%22%3A%22messages.1%22%7D&limit=2`
    ]);
  });

  it("count posts values to the count route and returns the count", async () => {
    const { calls, client } = recorder(() => json({ count: 37 }));
    expect(await client.threads.count({ entry: "support", values: { stage: "review" } })).toBe(37);
    expect(calls.map((call) => [call.method, call.url])).toEqual([["POST", `${BASE}/studio/v1/threads/count`]]);
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ entry: "support", values: { stage: "review" } });
  });

  const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`a${index}`, `p${index}`]));
  const ten = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`a${index}`, `p${index}`]));
  const malformed: Array<[string, unknown]> = [
    ["values as an array", { values: [1, 2] }],
    ["values as null", { values: null }],
    ["values as a string", { values: "{\"stage\":\"review\"}" }],
    ["extract as a string", { extract: "topic" }],
    ["extract as an array", { extract: ["messages.0"] }],
    ["extract with 11 entries", { extract: eleven }],
    ["extract with a value that is not a string", { extract: { topic: 0 } }]
  ];

  it.each(malformed)("search and list refuse %s with invalid_request before any request", async (_label, filter) => {
    const { calls, client } = recorder(() => json(PAGE));
    for (const run of [() => client.threads.search(filter as RemoteThreadSearchQuery), () => client.threads.list(filter as RemoteThreadQuery)]) {
      const refused = await refusal(run);
      expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
      expect(refused.message).toMatch(/values|extract/);
    }
    expect(calls).toHaveLength(0);
  });

  it.each(malformed.filter(([label]) => label.startsWith("values")))("count refuses %s with invalid_request before any request", async (_label, filter) => {
    const { calls, client } = recorder(() => json(PAGE));
    const refused = await refusal(() => client.threads.count(filter as RemoteThreadQuery));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });

  it("count refuses extract, which only a list answers, before any request", async () => {
    const { calls, client } = recorder(() => json(PAGE));
    // The public count filter type leaves extract out; a caller without types is refused at runtime.
    // @ts-expect-error extract is not a count filter
    const refused = await refusal(() => client.threads.count({ extract: { topic: "topic" } }));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(refused.message).toMatch(/extract/);
    expect(calls).toHaveLength(0);
  });

  it("accepts an extract with 10 entries", async () => {
    const { calls, client } = recorder(() => json(PAGE));
    await client.threads.search({ extract: ten });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("extract")).toBe(JSON.stringify(ten));
  });
});
