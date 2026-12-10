// A subgraph's checkpoints by `checkpoint_ns`, as LangGraph selects them: threads.getState, threads.getHistory and
// threads.updateState send the namespace to the server (checkpointNs) next to the checkpoint id. Deterministic HTTP
// fixtures only: a recording transport, no server and no model.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const THREAD = "/studio/v1/threads/t%201";

function recorder() {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({
      method: init?.method ?? "GET", path: url.slice(BASE.length),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined
    });
    const body = init?.method === "POST" ? { run: { id: "r2" }, plan: {}, state: {} }
      : url.includes("/history") ? { order: "newest_first", items: [], before: null }
      : { threadId: "t 1", runId: "child-run", checkpointNs: "mid", state: null };
    return new Response(JSON.stringify(body), { status: init?.method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } });
  };
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("subgraph checkpoints by checkpoint_ns", () => {
  it("getState sends a subgraph namespace with or without a checkpoint id", async () => {
    const { calls, client } = recorder();
    await client.threads.getState("t 1", { checkpoint: { checkpoint_id: "c/1", checkpoint_ns: "mid" } });
    await client.threads.getState("t 1", { checkpoint: { checkpoint_ns: "mid:mid" }, subgraphs: true });
    await client.threads.getState("t 1", { checkpoint: { checkpointId: "c/1", checkpoint_ns: "" } });
    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ["GET", `${THREAD}/state?checkpointId=c%2F1&checkpointNs=mid`],
      ["GET", `${THREAD}/state?checkpointNs=mid%3Amid&subgraphs=true`],
      ["GET", `${THREAD}/state?checkpointId=c%2F1`]
    ]);
  });

  it("getHistory lists a subgraph namespace, from a checkpoint or from its newest", async () => {
    const { calls, client } = recorder();
    await client.threads.getHistory("t 1", { checkpoint: { checkpoint_id: "c/1", checkpoint_ns: "mid" }, limit: 5 });
    await client.threads.getHistory("t 1", { checkpoint: { checkpoint_ns: "mid" } });
    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ["GET", `${THREAD}/history?limit=5&checkpoint=c%2F1&checkpointNs=mid`],
      ["GET", `${THREAD}/history?checkpointNs=mid`]
    ]);
  });

  it("updateState writes into the subgraph the namespace names", async () => {
    const { calls, client } = recorder();
    await client.threads.updateState("t 1", { answer: "edited" }, { checkpoint: { checkpoint_id: "c/1", checkpoint_ns: "mid" }, asNode: "in" });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", `${THREAD}/state`, { values: { answer: "edited" }, asNode: "in", checkpointId: "c/1", checkpointNs: "mid" }]
    ]);
  });

  it("updateState sends a namespace with no checkpoint id, to write at the namespace's newest writable checkpoint", async () => {
    const { calls, client } = recorder();
    await client.threads.updateState("t 1", { answer: "edited" }, { checkpointNs: "mid", asNode: "in" });
    await client.threads.updateState("t 1", { answer: "edited" }, { checkpoint: { checkpoint_ns: "mid" } });
    await client.threads.updateState("t 1", { answer: "edited" }, { checkpointNs: "mid", checkpoint: { checkpoint_ns: "mid" } });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", `${THREAD}/state`, { values: { answer: "edited" }, asNode: "in", checkpointNs: "mid" }],
      ["POST", `${THREAD}/state`, { values: { answer: "edited" }, checkpointNs: "mid" }],
      ["POST", `${THREAD}/state`, { values: { answer: "edited" }, checkpointNs: "mid" }]
    ]);
  });

  it("updateState takes checkpointNs beside checkpointId, and refuses one that differs from checkpoint_ns", async () => {
    const { calls, client } = recorder();
    await client.threads.updateState("t 1", { answer: "edited" }, { checkpointId: "c/1", checkpointNs: "mid" });
    await client.threads.updateState("t 1", { answer: "edited" }, { checkpointNs: "mid", checkpoint: { checkpoint_id: "c/1", checkpoint_ns: "mid" } });
    expect(calls.map((call) => call.body)).toEqual([
      { values: { answer: "edited" }, checkpointId: "c/1", checkpointNs: "mid" }, { values: { answer: "edited" }, checkpointId: "c/1", checkpointNs: "mid" }
    ]);
    for (const options of [{ checkpointId: "c/1", checkpointNs: "  " }, { checkpointNs: "other", checkpoint: { checkpoint_id: "c/1", checkpoint_ns: "mid" } }]) {
      const error = await refusal(client.threads.updateState("t 1", { a: 1 }, options as never));
      expect(error.code).toBe("invalid_request");
    }
    expect(calls).toHaveLength(2);
  });

  const refused: Array<[string, (client: ReturnType<typeof connect>) => Promise<unknown>]> = [
    ["a namespace that is not a string", (client) => client.threads.getState("t 1", { checkpoint: { checkpoint_ns: 1 } } as never)],
    ["a blank namespace in history", (client) => client.threads.getHistory("t 1", { checkpoint: { checkpoint_ns: "  " } } as never)],
    ["a namespace with a lone surrogate", (client) => client.threads.getHistory("t 1", { checkpoint: { checkpoint_ns: "mid\uD800" } } as never)],
    ["an update with an empty namespace and no checkpoint id", (client) => client.threads.updateState("t 1", { a: 1 }, { checkpoint: { checkpoint_ns: "" } } as never)],
    ["an empty selector", (client) => client.threads.getState("t 1", { checkpoint: {} } as never)]
  ];
  it.each(refused)("refuses %s before any request", async (_label, call) => {
    const { calls, client } = recorder();
    const error = await refusal(call(client));
    expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });
});
