import { describe, expect, it, vi } from "vitest";
import {
  connect, RemoteAgentError, type RemoteAgentClient, type RemoteEntryGraphOptions,
  type RemoteEntrySchemas, type RemoteGraphDocument, type RemoteSignalOptions
} from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ASSISTANT = { id: "as 1/a", entryId: "support", name: "Support", versions: [] };
const GRAPH = {
  protocol: "studio-graph/1", entryId: "support", kind: "workflow", static: true, workflowId: "support",
  name: "Support", fingerprint: "sha256:example", entryNodeIds: [], outputNodeId: null,
  xray: { requested: 2, available: 3 }, nodes: [], edges: [], issues: [], extension: { keep: [null, false] }
};
const SCHEMAS = {
  protocol: "studio-schemas/1", entryId: "support", input: { source: "manifest", schema: { type: "object" } },
  output: null, state: null, tools: [], extension: { keep: [null, false] }
};

// Describe the additive surface here so the tests can run against a client without these methods.
interface AssistantReads {
  getGraph(assistantId: string, options?: RemoteEntryGraphOptions): Promise<RemoteGraphDocument>;
  getSchemas(assistantId: string, options?: RemoteSignalOptions): Promise<RemoteEntrySchemas>;
}
const reads = (client: RemoteAgentClient) => client.assistants as typeof client.assistants & AssistantReads;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function recorder(answer: (index: number) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return answer(calls.length - 1);
  };
  return { calls, fetch };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

const operations = [
  { name: "getGraph", suffix: "graph", result: GRAPH, call: (client: RemoteAgentClient, id: string, signal?: AbortSignal) =>
    reads(client).getGraph(id, signal === undefined ? {} : { signal }) },
  { name: "getSchemas", suffix: "schemas", result: SCHEMAS, call: (client: RemoteAgentClient, id: string, signal?: AbortSignal) =>
    reads(client).getSchemas(id, signal === undefined ? {} : { signal }) }
];

describe.each(operations)("assistants.$name", ({ name, suffix, result, call }) => {
  it("resolves the assistant's entry then returns the entry response unchanged", async () => {
    const { calls, fetch } = recorder((index) => json(index === 0 ? ASSISTANT : result));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(typeof Reflect.get(client.assistants, name)).toBe("function");
    expect(await call(client, "as 1/a")).toEqual(result);
    expect(calls.map(({ url, init }) => [init?.method, url, init?.body])).toEqual([
      ["GET", `${BASE}/studio/v1/presets/as%201%2Fa`, undefined],
      ["GET", `${BASE}/studio/v1/entries/support/${suffix}`, undefined]
    ]);
    for (const { url, init } of calls) {
      expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}` });
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("manual");
      expect(url).not.toContain(TOKEN);
    }
  });

  it("passes the same abort signal to both reads", async () => {
    const { calls, fetch } = recorder((index) => json(index === 0 ? ASSISTANT : result));
    const signal = new AbortController().signal;
    await call(connect(BASE, { token: TOKEN, fetch }), "as_1", signal);
    expect(calls).toHaveLength(2);
    for (const { init } of calls) expect(init?.signal).toBe(signal);
  });

  it("encodes the resolved entry as one path segment", async () => {
    const { calls, fetch } = recorder((index) => json(index === 0 ? { ...ASSISTANT, entryId: "entry /?x#" } : result));
    await call(connect(BASE, { token: TOKEN, fetch }), "as_1");
    expect(calls[1]!.url).toBe(`${BASE}/studio/v1/entries/entry%20%2F%3Fx%23/${suffix}`);
  });

  it("refuses an empty or non-string assistant id before any request", async () => {
    for (const id of ["", null, undefined, 1, false, {}, []]) {
      const { calls, fetch } = recorder(() => json(ASSISTANT));
      const error = await refusal(call(connect(BASE, { token: TOKEN, fetch }), id as string));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
      expect(calls).toHaveLength(0);
    }
  });

  it("refuses malformed assistant responses after only the assistant read", async () => {
    for (const answer of [null, [], "support", 7, {}, { entry_id: "support" }, { entryId: null },
      { entryId: 1 }, { entryId: false }, { entryId: [] }, { entryId: {} }, { entryId: "" },
      { __proto__: { entryId: "support" } }]) {
      const { calls, fetch } = recorder(() => json(answer));
      const error = await refusal(call(connect(BASE, { token: TOKEN, fetch }), "as_1"));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_response", undefined]);
      expect(calls).toHaveLength(1);
    }
  });

  it("never reads an inherited entryId, even an inherited getter", async () => {
    const inherited = vi.fn(() => "support");
    const answer = Object.create(Object.defineProperty({}, "entryId", { get: inherited }));
    const { calls, fetch } = recorder(() => json({}));
    const parse = vi.spyOn(JSON, "parse").mockImplementationOnce(() => answer);
    try {
      const error = await refusal(call(connect(BASE, { token: TOKEN, fetch }), "as_1"));
      expect([error.status, error.code]).toEqual([null, "invalid_response"]);
      expect(inherited).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
    } finally { parse.mockRestore(); }
  });

  for (const stage of [0, 1]) {
    it(`preserves server status, code and details at request ${stage + 1}, without retries`, async () => {
      for (const status of [401, 403, 404, 409, 503]) {
        const wire = { code: "read_refused", message: "Cannot read this resource.", details: { reason: "unavailable", nested: [1, null] } };
        const { calls, fetch } = recorder((index) => index < stage ? json(ASSISTANT) : json({ error: wire }, status));
        const error = await refusal(call(connect(BASE, { token: TOKEN, fetch }), "as_1"));
        expect([error.status, error.code, error.details]).toEqual([status, wire.code, wire.details]);
        expect(calls).toHaveLength(stage + 1);
      }
    });

    it(`does not retry a proxy 503 or a network failure at request ${stage + 1}`, async () => {
      for (const network of [false, true]) {
        const { calls, fetch } = recorder((index) => {
          if (index < stage) return json(ASSISTANT);
          if (network) throw new TypeError("fetch failed");
          return new Response("Service unavailable", { status: 503 });
        });
        const error = await refusal(call(connect(BASE, { token: TOKEN, fetch }), "as_1"));
        expect([error.status, error.code]).toEqual(network ? [null, "network_error"] : [503, "http_503"]);
        expect(calls).toHaveLength(stage + 1);
      }
    });

    it(`keeps invalid JSON handling at request ${stage + 1}`, async () => {
      const { calls, fetch } = recorder((index) => index < stage ? json(ASSISTANT) : new Response("not JSON", { status: 200 }));
      const error = await refusal(call(connect(BASE, { token: TOKEN, fetch }), "as_1"));
      expect([error.status, error.code]).toEqual([200, "invalid_response"]);
      expect(calls).toHaveLength(stage + 1);
    });
  }
});

describe("assistants.getGraph xray", () => {
  it("defaults to the collapsed graph with no options", async () => {
    const { calls, fetch } = recorder((index) => json(index === 0 ? ASSISTANT : GRAPH));
    expect(await reads(connect(BASE, { token: TOKEN, fetch })).getGraph("as_1")).toEqual(GRAPH);
    expect(calls.map(({ url }) => url)).toEqual([
      `${BASE}/studio/v1/presets/as_1`, `${BASE}/studio/v1/entries/support/graph`
    ]);
  });

  it.each([0, -1, 1, 2, 99, 100, 1.5])("handles xray=%s exactly as client.graph does", async (xray) => {
    const { calls, fetch } = recorder((index) => json(index === 0 ? ASSISTANT : GRAPH));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await reads(client).getGraph("as_1", { xray })).toEqual(GRAPH);
    await client.graph("support", { xray });
    expect(calls).toHaveLength(3);
    expect(calls[0]!.url).toBe(`${BASE}/studio/v1/presets/as_1`);
    expect(calls[1]!.url).toBe(`${BASE}/studio/v1/entries/support/graph${xray > 0 ? `?xray=${xray}` : ""}`);
    expect(calls[1]!.url).toBe(calls[2]!.url);
  });
});

it("assistants.getSchemas accepts no options and matches client.schemas", async () => {
  const { calls, fetch } = recorder((index) => json(index === 0 ? ASSISTANT : SCHEMAS));
  const client = connect(BASE, { token: TOKEN, fetch });
  expect(await reads(client).getSchemas("as_1")).toEqual(SCHEMAS);
  expect(await client.schemas("support")).toEqual(SCHEMAS);
  expect(calls).toHaveLength(3);
  expect(calls[1]!.url).toBe(calls[2]!.url);
});
