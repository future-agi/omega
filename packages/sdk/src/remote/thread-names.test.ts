import { describe, expect, it } from "vitest";
import {
  connect, RemoteAgentError, type RemoteAgentClient, type RemoteHistoryPage, type RemotePage, type RemoteThreadState
} from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const THREAD_ID = "t 1/a";
const THREAD_PATH = `${BASE}/studio/v1/threads/t%201%2Fa`;
type State = { messages: string[]; count: number };

// Declare the expected additions here so this suite also compiles against the client without these methods.
// The cast supplies no implementation: a missing method must fail when called.
interface ThreadNames {
  getState(threadId: string): Promise<RemoteThreadState<State>>;
  getHistory(threadId: string, page?: RemotePage): Promise<RemoteHistoryPage>;
}
const names = (client: RemoteAgentClient<State>) => client.threads as typeof client.threads & ThreadNames;

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly init: RequestInit | undefined;
}
function recorder(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), init });
    return answer();
  };
  return { calls, client: connect<State>(BASE, { token: TOKEN, fetch }) };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}
function expectRead(call: Call, url: string): void {
  expect([call.method, call.url, call.init?.body]).toEqual(["GET", url, undefined]);
  expect(Object.fromEntries(call.headers.entries())).toEqual({
    accept: "application/json", authorization: `Bearer ${TOKEN}`
  });
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  expect(call.url).not.toContain(TOKEN);
}

const STATE: RemoteThreadState<State> = {
  threadId: THREAD_ID, runId: "r/1",
  state: {
    runId: "r/1", threadId: THREAD_ID, status: "paused", checkpointId: "cp/2", phase: "after_superstep",
    superstep: 2, values: { messages: ["Hello"], count: 2 }, next: ["answer"], completed: ["start"], output: null
  }
};
// getState answers the Omega envelope with LangGraph's keys beside it, each read from the state the server sent.
const LANGGRAPH_STATE = {
  ...STATE, values: { messages: ["Hello"], count: 2 }, next: ["answer"],
  checkpoint: { thread_id: THREAD_ID, checkpoint_ns: "", checkpoint_id: "cp/2", checkpoint_map: {} },
  parent_checkpoint: null, created_at: null, metadata: {}, tasks: [], interrupts: []
};
const LANGGRAPH_EMPTY = {
  threadId: THREAD_ID, runId: null, state: null, values: {}, next: [], checkpoint: null, parent_checkpoint: null,
  created_at: null, metadata: {}, tasks: [], interrupts: []
};
const HISTORY: RemoteHistoryPage = {
  order: "newest_first",
  items: [{
    runId: "r/1", threadId: THREAD_ID,
    checkpoint: {
      id: "cp/2", phase: "after_superstep", superstep: 2, createdAt: "2026-11-01T00:00:00.000Z",
      completedNodeIds: ["start"], scheduledNodeIds: ["start"], matchedEdgeIds: [], nextNodeIds: ["answer"],
      state: { messages: ["Hello"], count: 2 }
    }
  }],
  before: "cp 2/a+?"
};

// Runtime-only calls exercise arguments outside the deliberately narrow public signatures.
const dynamic = (method: unknown) => method as (...args: unknown[]) => Promise<unknown>;

describe("threads.getState", () => {
  it("sends exactly state's GET, with no query or body, and returns the typed state envelope", async () => {
    const { calls, client } = recorder(() => json(200, STATE));
    const result = await names(client).getState(THREAD_ID);
    expect(result).toEqual(LANGGRAPH_STATE);
    expect(result.state?.values?.count).toBe(2);
    expect(await client.threads.state(THREAD_ID)).toEqual(STATE);
    expect(calls).toHaveLength(2);
    for (const call of calls) expectRead(call, `${THREAD_PATH}/state`);
  });

  it("keeps the null state and run id of a thread with no runs", async () => {
    const answer = { threadId: THREAD_ID, runId: null, state: null };
    const { calls, client } = recorder(() => json(200, answer));
    expect(await names(client).getState(THREAD_ID)).toEqual(LANGGRAPH_EMPTY);
    expect(calls).toHaveLength(1);
  });

  const unsupported: Array<[string, unknown[]]> = [
    ["positional subgraphs", [undefined, true]],
    ["a null checkpoint", [null]]
  ];
  it.each(unsupported)("refuses %s before any request", async (_label, args) => {
    const { calls, client } = recorder(() => json(200, STATE));
    const error = await refusal(dynamic(names(client).getState)(THREAD_ID, ...args));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(error.message).toMatch(/checkpoint|subgraphs/);
    expect(error.message).not.toContain("marker-checkpoint");
    expect(calls).toHaveLength(0);
  });
});

describe("threads.getHistory", () => {
  it("sends exactly history's paged GET and returns the whole envelope without flattening or following its cursor", async () => {
    const { calls, client } = recorder(() => json(200, HISTORY));
    const page = Object.freeze({ limit: 3, before: "cp 2/a+?" });
    const result = await names(client).getHistory(THREAD_ID, page);
    expect(result).toEqual(HISTORY);
    expect(calls).toHaveLength(1);
    expect(await client.threads.history(THREAD_ID, page)).toEqual(result);
    expect(calls).toHaveLength(2);
    for (const call of calls) expectRead(call, `${THREAD_PATH}/history?limit=3&before=cp+2%2Fa%2B%3F`);
    expect(page).toEqual({ limit: 3, before: "cp 2/a+?" });
  });

  it("leaves omitted page defaults to the server and supports each page field alone", async () => {
    const empty = { order: "newest_first", items: [], before: null };
    const { calls, client } = recorder(() => json(200, empty));
    const threads = names(client);
    expect(await threads.getHistory(THREAD_ID)).toEqual(empty);
    await threads.getHistory(THREAD_ID, {});
    await threads.getHistory(THREAD_ID, undefined);
    await threads.getHistory(THREAD_ID, { limit: 1 });
    await threads.getHistory(THREAD_ID, { before: "cp/1" });
    expect(calls).toHaveLength(5);
    ["", "", "", "?limit=1", "?before=cp%2F1"].forEach((query, index) =>
      expectRead(calls[index]!, `${THREAD_PATH}/history${query}`));
  });

  const unsupported: Array<[string, unknown[]]> = [
    ["subgraphs", [{ subgraphs: false }]],
    ["offset", [{ offset: 0 }]],
    ["an extra positional filter", [{ limit: 2 }, { metadata: {} }]],
    ["null", [null]], ["an array", [[]]], ["a string", ["marker-filter"]], ["a number", [3]]
  ];
  it.each(unsupported)("refuses %s before any request", async (_label, args) => {
    const { calls, client } = recorder(() => json(200, HISTORY));
    const error = await refusal(dynamic(names(client).getHistory)(THREAD_ID, ...args));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(error.message).toMatch(/limit.*before.*metadata.*checkpoint/);
    expect(error.message).not.toMatch(/marker|filter-value/);
    expect(calls).toHaveLength(0);
  });

  it("leaves limit validation to the server exactly as history does", async () => {
    const body = { error: { code: "invalid_request", message: "Invalid page.", details: { field: "limit" } } };
    const { calls, client } = recorder(() => json(400, body));
    for (const method of [names(client).getHistory, client.threads.history]) {
      const error = await refusal(method(THREAD_ID, { limit: 0 }));
      expect([error.status, error.code, error.details]).toEqual([400, "invalid_request", { field: "limit" }]);
    }
    expect(calls).toHaveLength(2);
    for (const call of calls) expectRead(call, `${THREAD_PATH}/history?limit=0`);
  });
});

describe("thread read aliases preserve failures without retries", () => {
  const operations: Array<[string, (client: RemoteAgentClient<State>) => Promise<unknown>]> = [
    ["getState", (client) => names(client).getState(THREAD_ID)],
    ["getHistory", (client) => names(client).getHistory(THREAD_ID, { limit: 2 })]
  ];
  it.each(operations)("%s preserves the server's refusal status, code and details", async (_label, call) => {
    const { calls, client } = recorder(() => json(404, {
      error: { code: "not_found", message: "No thread has this id.", details: { resource: "thread" } }
    }));
    const error = await refusal(call(client));
    expect([error.status, error.code, error.details]).toEqual([404, "not_found", { resource: "thread" }]);
    expect(calls).toHaveLength(1);
  });
  it.each(operations)("%s does not retry a 503", async (_label, call) => {
    const { calls, client } = recorder(() => new Response("Service unavailable", { status: 503 }));
    const error = await refusal(call(client));
    expect([error.status, error.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });
  it.each(operations)("%s does not retry a network failure", async (_label, call) => {
    const { calls, client } = recorder(() => { throw new TypeError("fetch failed"); });
    const error = await refusal(call(client));
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });
});
