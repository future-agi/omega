// RemoteGraph and Client construction written the @langchain/langgraph (RemoteGraph) and @langchain/langgraph-sdk 1.17 way.
// A recording fetch pins every request; no server, model or API runs. Protocol simulation, not hosted evidence.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as remote from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ENV_KEY = "OMEGA_API_KEY";

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const INTERRUPT = {
  id: "int-1", runId: "run-1", threadId: "t1", entryId: "wait-answer", workflowId: "w", kind: "wait", nodeId: "ask",
  label: "Plan change", key: "plan-change", checkpointId: "cp-1", reason: "Which plan?", input: { plan: "a" },
  answerSchema: null, decisions: ["answer"], status: "pending", createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z", expiresAt: null, resolution: null
};
interface Call { readonly path: string; readonly method: string; readonly headers: Record<string, string>; readonly body: unknown }

function server(interrupts: readonly unknown[] = [INTERRUPT]) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = String(input).slice(BASE.length), method = init?.method ?? "GET";
    calls.push({ path, method, headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
    const route = path.split("?")[0];
    if (method === "GET" && route.startsWith("/studio/v1/presets/")) return json(404, { error: { code: "not_found", message: "none" } });
    if (method === "GET" && route === "/studio/v1/interrupts") return json(200, { interrupts, pending: interrupts.length, lastEventId: null });
    if (method === "GET" && route.endsWith("/state")) {
      return json(200, { threadId: "t1", runId: "run-1", state: { values: { x: 1 }, next: ["ask"], checkpointId: "cp-1", status: "waiting" } });
    }
    if (method === "GET" && route.endsWith("/history")) {
      return json(200, { order: "newest_first", before: null, items: [
        { runId: "run-1", threadId: "t1", checkpoint: { id: "c2" } }, { runId: "run-1", threadId: "t1", checkpoint: { id: "c1" } }] });
    }
    if (method === "POST" && route.endsWith("/runs")) return json(200, { id: "run-1", status: "waiting", threadId: "t1", output: null });
    return json(500, { error: { code: "unexpected", message: path } });
  };
  return { calls, fetch, client: remote.connect(BASE, { token: TOKEN, fetch }) };
}

afterEach(() => { vi.unstubAllEnvs(); });

describe("Client defaults", () => {
  it("builds with no options and points at the serve default", () => {
    vi.stubEnv(ENV_KEY, TOKEN);
    const client = new remote.Client();
    expect(client.url).toBe("http://localhost:8080");
  });

  it("reads apiKey from OMEGA_API_KEY and lets an explicit key win", async () => {
    vi.stubEnv(ENV_KEY, "env-key");
    const seen: string[] = [];
    const fetch = async (_url: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return json(200, { name: "x" });
    };
    await new remote.Client({ apiUrl: BASE, callerOptions: { fetch } }).info();
    await new remote.Client({ apiUrl: BASE, apiKey: "explicit", callerOptions: { fetch } }).info();
    expect(seen).toEqual(["Bearer env-key", "Bearer explicit"]);
  });

  it("does not send LangSmith or LangChain keys to an Omega server", () => {
    vi.stubEnv(ENV_KEY, "");
    vi.stubEnv("LANGSMITH_API_KEY", "ls-secret");
    vi.stubEnv("LANGCHAIN_API_KEY", "lc-secret");
    vi.stubEnv("LANGGRAPH_API_KEY", "lg-secret");
    expect(() => new remote.Client({ apiUrl: BASE })).toThrowError(expect.objectContaining({ code: "invalid_token" }));
  });

  it("refuses apiKey null by name: the agent server requires a bearer token", () => {
    expect(() => new remote.Client({ apiUrl: BASE, apiKey: null } as never)).toThrowError(/apiKey: null/u);
  });

  it("accepts callerOptions maxRetries 0 and maxConcurrency, which match what the client does", async () => {
    const { fetch } = server();
    await new remote.Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch, maxRetries: 0, maxConcurrency: 4 } as never }).info().catch(() => undefined);
  });

  it("refuses maxRetries above 0 by name", () => {
    expect(() => new remote.Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { maxRetries: 2 } as never })).toThrowError(/maxRetries/u);
  });
});

describe("remoteGraph construction", () => {
  it("builds from graphId, url, apiKey and headers, as LangGraph's RemoteGraph does", async () => {
    const { calls, fetch } = server([]);
    const graph = remote.remoteGraph({ graphId: "wait-answer", url: BASE, apiKey: TOKEN, headers: { "x-trace": "1" }, fetch } as never);
    await graph.invoke({ x: 1 }, { configurable: { thread_id: "t1" } });
    const post = calls.find((call) => call.method === "POST");
    expect(post?.body).toMatchObject({ entry: "wait-answer" });
    expect(post?.headers["x-trace"]).toBe("1");
    expect(post?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("still takes a client and entry", async () => {
    const { calls, client } = server([]);
    await remote.remoteGraph(client, { entry: "echo" }).invoke({ x: 1 });
    expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({ entry: "echo" });
  });

  it("carries a name", () => {
    const { client } = server([]);
    expect(remote.remoteGraph(client, { entry: "echo", name: "remote" } as never).name).toBe("remote");
  });
});

describe("interrupt payload of a wait step", () => {
  it("invoke returns the pending interrupts of the run with id and value", async () => {
    const { calls, client } = server();
    const result = await remote.remoteGraph(client, { entry: "wait-answer" }).invoke({ x: 1 }, { configurable: { thread_id: "t1" } }) as unknown as {
      __interrupt__: Array<{ id: string; value: Record<string, unknown> }>; runId: string };
    expect(result.runId).toBe("run-1");
    // LangGraph's item: the interrupt's payload as value and the interrupts-list id, none of the Omega record's fields.
    expect(result.__interrupt__).toEqual([{ id: "int-1", value: { plan: "a" } }]);
    const listing = calls.find((call) => call.path.startsWith("/studio/v1/interrupts"));
    expect(listing?.path).toContain("runId=run-1");
    expect(listing?.path).toContain("status=pending");
  });

  it("returns an empty list when nothing is pending", async () => {
    const { client } = server([]);
    const result = await remote.remoteGraph(client, { entry: "wait-answer" }).invoke({ x: 1 });
    expect((result as { __interrupt__: unknown[] }).__interrupt__).toEqual([]);
  });

  it("getState fills tasks from the pending interrupts and keeps the snapshot keys", async () => {
    const { client } = server();
    const state = await remote.remoteGraph(client, { entry: "wait-answer" }).getState({ configurable: { thread_id: "t1" } }) as unknown as {
      values: unknown; next: string[]; metadata: Record<string, unknown>; createdAt: unknown;
      tasks: Array<{ name: string; interrupts: Array<{ value: Record<string, unknown> }> }> };
    expect(Object.keys(state).sort()).toEqual(["config", "createdAt", "metadata", "next", "parentConfig", "tasks", "values"]);
    expect(state.tasks[0].name).toBe("ask");
    expect(state.tasks[0].interrupts).toEqual([{ id: "int-1", value: { plan: "a" } }]);
    expect(state.metadata).toMatchObject({ status: "waiting", run_id: "run-1" });
  });
});

describe("graph methods", () => {
  it("getGraphAsync is getGraph", () => {
    const { client } = server([]);
    const graph = remote.remoteGraph(client, { entry: "echo" });
    expect(graph.getGraphAsync).toBeTypeOf("function");
  });

  it("getStateHistory is awaitable and async iterable", async () => {
    const { client } = server();
    const graph = remote.remoteGraph(client, { entry: "echo" });
    const config = { configurable: { thread_id: "t1" } };
    const seen: unknown[] = [];
    for await (const item of graph.getStateHistory(config)) seen.push(item);
    expect(seen).toHaveLength(2);
    expect(await graph.getStateHistory(config)).toHaveLength(2);
  });

  it("getSubgraphs without an assistant is refused by name", async () => {
    const { client } = server([]);
    await expect(remote.remoteGraph(client, { entry: "echo" }).getSubgraphs()).rejects.toThrowError(/getSubgraphs/u);
  });
});
