// assistants.count takes LangGraph's graphId as an alias of entry, with the same rules as assistants.search: a
// recording fake fetch answers `POST /studio/v1/presets/count`, so each case pins the request body and that refusals
// happen before any request. No server runs.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const COUNT = "/studio/v1/presets/count";
const ENTRY = "support /?#%é";

function deployment() {
  const calls: Array<{ path: string; method: string; body: string | undefined; init: RequestInit | undefined }> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = url.slice(BASE.length);
    calls.push({ path, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined, init });
    const answer = path === COUNT ? { count: 3 } : { presets: [], total: 0 };
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

// The option is new on count; this call type keeps the file compilable against a client whose count does not know it.
type CountOptions = { readonly entry?: unknown; readonly graphId?: unknown; readonly name?: string; readonly metadata?: Record<string, string>; readonly signal?: AbortSignal };
const count = (client: ReturnType<typeof deployment>["client"], options: CountOptions) =>
  client.assistants.count(options as unknown as Parameters<typeof client.assistants.count>[0]);

describe("assistants.count: graphId is an alias for entry", () => {
  it("graphId alone sends the entry filter", async () => {
    const { calls, client } = deployment();
    expect(await count(client, { graphId: ENTRY })).toBe(3);
    expect(calls.map(call => [call.method, call.path])).toEqual([["POST", COUNT]]);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ entryId: ENTRY });
  });

  it("graphId with an agreeing entry sends one entry filter", async () => {
    const { calls, client } = deployment();
    await count(client, { entry: ENTRY, graphId: ENTRY, name: "billing", metadata: { group: "a" } });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ entryId: ENTRY, name: "billing", metadata: { group: "a" } });
  });

  it("sends a body byte-identical to count({ entry })", async () => {
    const { calls, client } = deployment();
    await count(client, { entry: ENTRY, name: "billing", metadata: { group: "a" } });
    await count(client, { graphId: ENTRY, name: "billing", metadata: { group: "a" } });
    await count(client, { entry: ENTRY, graphId: ENTRY, name: "billing", metadata: { group: "a" } });
    expect(calls).toHaveLength(3);
    expect(calls[1]!.body).toBe(calls[0]!.body);
    expect(calls[2]!.body).toBe(calls[0]!.body);
  });

  it("sends the same entry filter as search with the same graphId", async () => {
    const { calls, client } = deployment();
    await client.assistants.search({ graphId: ENTRY });
    await count(client, { graphId: ENTRY });
    expect((JSON.parse(calls[0]!.body!) as { entryId: unknown }).entryId).toBe((JSON.parse(calls[1]!.body!) as { entryId: unknown }).entryId);
  });

  it("refuses a disagreeing pair before any request, with search's error", async () => {
    const { calls, client } = deployment();
    const counted = await refusal(count(client, { entry: "a", graphId: "b" }));
    const searched = await refusal(client.assistants.search({ entry: "a", graphId: "b" }));
    expect(calls).toHaveLength(0);
    expect(counted).toMatchObject({ status: null, code: "invalid_request" });
    expect(counted.message).toBe(searched.message);
  });

  it("refuses a non-string or empty graphId before any request, with search's error", async () => {
    const { calls, client } = deployment();
    for (const graphId of [1, "", null, true, ["a"], {}, new String("a")]) {
      const counted = await refusal(count(client, { graphId }));
      const searched = await refusal(client.assistants.search({ graphId } as unknown as Parameters<typeof client.assistants.search>[0]));
      expect(counted).toMatchObject({ status: null, code: "invalid_request" });
      expect(counted.message).toBe(searched.message);
    }
    expect(calls).toHaveLength(0);
  });

  it("leaves an undefined graphId out and ignores one the options only inherit", async () => {
    const { calls, client } = deployment();
    await count(client, { graphId: undefined });
    await count(client, Object.create({ graphId: ENTRY }) as CountOptions);
    expect(calls.map(call => JSON.parse(call.body!) as unknown)).toEqual([{}, {}]);
  });

  it("reads graphId once and passes the caller's signal", async () => {
    const { calls, client } = deployment();
    let reads = 0;
    const signal = new AbortController().signal;
    const options = { signal } as Record<string, unknown>;
    Object.defineProperty(options, "graphId", { enumerable: true, get() { reads += 1; return ENTRY; } });
    await count(client, options as CountOptions);
    expect(reads).toBe(1);
    expect(calls[0]!.init?.signal).toBe(signal);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ entryId: ENTRY });
  });
});
