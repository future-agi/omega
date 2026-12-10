// Assistant search aliases and sort fields over a recording fake fetch of the server's search route.
// These are protocol fixtures, not live-provider or native-agent acceptance tests.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAssistantSearchOptions } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const SEARCH = "/studio/v1/presets/search";
const ENTRY = "zeta ops /?#%é";

interface Call { readonly path: string; readonly method: string; readonly body: unknown; readonly init: RequestInit | undefined }

function deployment() {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ path: url.slice(BASE.length), method: init?.method ?? "GET", body: JSON.parse(String(init?.body ?? "null")) as unknown, init });
    return new Response(JSON.stringify({ presets: [], total: 0 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("assistants.search: graphId is an alias for entry", () => {
  it("entry, graphId, and equal simultaneous aliases all send the same entryId", async () => {
    const { calls, client } = deployment();
    await client.assistants.search({ entry: ENTRY });
    await client.assistants.search({ graphId: ENTRY });
    await client.assistants.search({ entry: ENTRY, graphId: ENTRY });
    expect(calls.map((call) => [call.method, call.path])).toEqual([["POST", SEARCH], ["POST", SEARCH], ["POST", SEARCH]]);
    for (const call of calls) expect(call.body).toEqual({ entryId: ENTRY, limit: 10, offset: 0 });
  });

  it("passes the caller's signal on an alias-only search", async () => {
    const { calls, client } = deployment();
    const signal = new AbortController().signal;
    await client.assistants.search({ graphId: "a", sortBy: "name", signal });
    expect(calls[0]!.init?.signal).toBe(signal);
  });

  it("refuses disagreeing aliases before any request", async () => {
    const { calls, client } = deployment();
    const error = await refusal(client.assistants.search({ entry: "a", graphId: "b" }));
    expect(error.code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });
});

describe("assistants.search: sort fields", () => {
  const accepted: Array<[NonNullable<RemoteAssistantSearchOptions["sortBy"]>, string]> = [
    ["created_at", "createdAt"], ["updated_at", "updatedAt"], ["name", "name"], ["createdAt", "createdAt"], ["updatedAt", "updatedAt"]
  ];
  for (const [given, sent] of accepted) {
    it(`${given} is sent as sortBy ${sent}, with sortOrder asc when none is given`, async () => {
      const { calls, client } = deployment();
      await client.assistants.search({ sortBy: given });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body).toEqual({ sortBy: sent, sortOrder: "asc", limit: 10, offset: 0 });
    });
    it(`${given} keeps an explicit sortOrder`, async () => {
      const { calls, client } = deployment();
      await client.assistants.search({ sortBy: given, sortOrder: "desc" });
      await client.assistants.search({ sortBy: given, sortOrder: "asc" });
      expect(calls.map((call) => call.body)).toEqual([
        { sortBy: sent, sortOrder: "desc", limit: 10, offset: 0 },
        { sortBy: sent, sortOrder: "asc", limit: 10, offset: 0 }
      ]);
    });
  }

  it("sends neither sortBy nor sortOrder when neither is given", async () => {
    const { calls, client } = deployment();
    await client.assistants.search({});
    expect(calls[0]!.body).toEqual({ limit: 10, offset: 0 });
  });

  it("sends only sortOrder when it is given without sortBy", async () => {
    const { calls, client } = deployment();
    await client.assistants.search({ sortOrder: "desc" });
    expect(calls[0]!.body).toEqual({ sortOrder: "desc", limit: 10, offset: 0 });
  });

  for (const field of ["assistant_id", "graph_id"]) {
    it(`${field} is refused before any request, naming the accepted values`, async () => {
      const { calls, client } = deployment();
      const error = await refusal(client.assistants.search({ sortBy: field } as never));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("created_at");
      expect(error.message).toContain("updated_at");
      expect(error.message).toContain("name");
      expect(error.message).toContain("createdAt");
      expect(error.message).toContain("updatedAt");
      expect(calls).toHaveLength(0);
    });
  }

  it("refuses inherited names such as constructor or toString as sortBy", async () => {
    const { calls, client } = deployment();
    for (const sortBy of ["constructor", "toString", "__proto__"]) {
      expect((await refusal(client.assistants.search({ sortBy } as never))).code).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("assistants.search: validation before requests", () => {
  const invalid: Array<[string, unknown]> = [
    ["sortOrder", { sortOrder: "ASC" }], ["sortBy case", { sortBy: "Name" }], ["graphId type", { graphId: 1 }],
    ["empty graphId", { graphId: "" }], ["limit", { limit: 1001 }], ["offset", { offset: -1 }]
  ];
  for (const [label, options] of invalid) {
    it(`refuses an invalid ${label} with no request`, async () => {
      const { calls, client } = deployment();
      expect((await refusal(client.assistants.search(options as never))).code).toBe("invalid_request");
      expect(calls).toHaveLength(0);
    });
  }
});

describe("assistants.search: own fields on the sort path", () => {
  it("reads sortBy, sortOrder and graphId once and ignores values on Object.prototype", async () => {
    const reads: string[] = [];
    const options: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({ sortBy: "updated_at", sortOrder: "desc", graphId: "g" })) {
      Object.defineProperty(options, key, { enumerable: true, get() { reads.push(key); return value; } });
    }
    const { calls, client } = deployment();
    await client.assistants.search(options as never);
    expect(calls[0]!.body).toEqual({ entryId: "g", sortBy: "updatedAt", sortOrder: "desc", limit: 10, offset: 0 });
    expect(reads.sort()).toEqual(["graphId", "sortBy", "sortOrder"]);

    Object.defineProperty(Object.prototype, "sortBy", { value: "name", configurable: true });
    Object.defineProperty(Object.prototype, "sortOrder", { value: "desc", configurable: true });
    try {
      await client.assistants.search();
      expect(calls[1]!.body).toEqual({ limit: 10, offset: 0 });
    } finally {
      delete (Object.prototype as Record<string, unknown>)["sortBy"];
      delete (Object.prototype as Record<string, unknown>)["sortOrder"];
    }
  });
});

describe("assistants.search: refusals are not retried", () => {
  it("a network failure on a sorted, aliased search is sent once", async () => {
    let sent = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async () => { sent += 1; throw new TypeError("down"); } });
    expect((await refusal(client.assistants.search({ graphId: "a", sortBy: "name" }))).code).toBe("network_error");
    expect(sent).toBe(1);
  });
});
