// The client of @omega/sdk/langgraph runs wherever the SDK takes a client: remoteGraph sends one run and createRunStreamStore reads one
// run stream through it. A fake fetch answers; no server, no model. The type-level half is type-tests/langgraph-client-accepted.ts.
import { describe, expect, it } from "vitest";
import { createRunStreamStore, remoteGraph } from "../remote/index.js";
import { Client } from "./index.js";

const BASE = "https://agent.example/team";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function clientFor(answer: (method: string, path: string) => Response) {
  const calls: string[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? "GET"} ${url.slice(BASE.length)}`;
    calls.push(call);
    return answer(init?.method ?? "GET", url.slice(BASE.length));
  };
  return { calls, client: new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch } }) };
}

describe("the client of @omega/sdk/langgraph as the client of remoteGraph and createRunStreamStore", () => {
  it("remoteGraph invokes one run through it", async () => {
    const { client, calls } = clientFor(() => json({ id: "r1", status: "succeeded", output: { answer: "hi" }, threadId: null, entryId: "support", steps: [], checkpoints: [] }));
    expect(await remoteGraph(client, { entry: "support" }).invoke({ question: "hi" })).toEqual({ answer: "hi" });
    expect(calls).toEqual(["POST /studio/v1/runs"]);
  });

  it("createRunStreamStore reads one run stream through it", async () => {
    const values = `id: 1\nevent: values\ndata: ${JSON.stringify({ mode: "values", runId: "r1", seq: 1, ns: [], data: { checkpointId: "c", superstep: 0, values: { answer: "hi" } } })}\n\n`;
    const end = `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId: "r1", status: "succeeded" })}\n\n`;
    const { client, calls } = clientFor((method, path) => method === "POST" && path === "/studio/v1/runs"
      ? json({ id: "r1", status: "running", threadId: null }, 202)
      : path.startsWith("/studio/v1/runs/r1/stream") ? new Response(values + end, SSE) : json({ error: { code: "not_found", message: path } }, 404));
    const store = createRunStreamStore(client, { streamMode: ["values"] });
    await store.submit({ question: "hi" });
    for (let tries = 0; tries < 50 && store.getSnapshot().isLoading; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.getSnapshot().values).toEqual({ answer: "hi" });
    expect(calls[0]).toBe("POST /studio/v1/runs");
  });
});
