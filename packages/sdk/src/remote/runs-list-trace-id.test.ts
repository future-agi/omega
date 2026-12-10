import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const PAGE = { runs: [], total: 0, nextOffset: null };

function setup() {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const client = connect(BASE, { token: "test-token", fetch: async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(PAGE), { status: 200 });
  } });
  return { client, calls };
}

// The option is new; this call type keeps the file compilable against a client that does not know it.
type Options = { readonly threadId?: string; readonly status?: "failed"; readonly traceId?: unknown; readonly limit?: number };
const list = (client: ReturnType<typeof setup>["client"], options: Options) => client.runs.list(options as never);

describe("runs.list traceId", () => {
  it("sends traceId alone with the default page", async () => {
    const { client, calls } = setup();
    expect(await list(client, { traceId: "trace-1" })).toEqual(PAGE);
    expect(calls.map(call => call.url)).toEqual([`${BASE}/studio/v1/runs?traceId=trace-1&limit=10&offset=0`]);
    expect(calls[0]!.init?.method).toBe("GET");
    expect(calls[0]!.init?.body).toBeUndefined();
  });

  it("sends traceId with status and limit, encoded", async () => {
    const { client, calls } = setup();
    await list(client, { status: "failed", traceId: "a b/c&d", limit: 5 });
    expect(calls.map(call => call.url)).toEqual([`${BASE}/studio/v1/runs?status=failed&traceId=a+b%2Fc%26d&limit=5&offset=0`]);
  });

  it("leaves an undefined traceId out and keeps the query-free route", async () => {
    const { client, calls } = setup();
    await list(client, { traceId: undefined });
    expect(calls.map(call => call.url)).toEqual([`${BASE}/studio/v1/runs`]);
  });

  it("refuses a bad traceId, or one with threadId, before any request", async () => {
    const { client, calls } = setup();
    const bad: Options[] = [
      { traceId: "" }, { traceId: "x".repeat(257) }, { traceId: 1 }, { traceId: null }, { traceId: ["a"] }, { traceId: {} },
      { traceId: "t", threadId: "th-1" }
    ];
    for (const options of bad) {
      const promise = list(client, options);
      await expect(promise).rejects.toBeInstanceOf(RemoteAgentError);
      await expect(promise).rejects.toMatchObject({ status: null, code: "invalid_request" });
    }
    expect(calls).toEqual([]);
  });

  it("accepts a traceId of 256 characters", async () => {
    const { client, calls } = setup();
    await list(client, { traceId: "x".repeat(256) });
    expect(calls).toHaveLength(1);
  });

  it("ignores a traceId the options only inherit", async () => {
    const { client, calls } = setup();
    await list(client, Object.create({ traceId: "inherited" }) as Options);
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.traceId = "from-object-prototype";
    try {
      await list(client, {});
    } finally {
      delete proto.traceId;
    }
    expect(calls.map(call => call.url)).toEqual([`${BASE}/studio/v1/runs`, `${BASE}/studio/v1/runs`]);
  });

  it("reads traceId once, even when it is an accessor", async () => {
    const { client, calls } = setup();
    let reads = 0;
    const options = {} as Record<string, unknown>;
    Object.defineProperty(options, "traceId", { enumerable: true, get() { reads += 1; return "trace-1"; } });
    await list(client, options as Options);
    expect(reads).toBe(1);
    expect(calls.map(call => call.url)).toEqual([`${BASE}/studio/v1/runs?traceId=trace-1&limit=10&offset=0`]);
  });
});
