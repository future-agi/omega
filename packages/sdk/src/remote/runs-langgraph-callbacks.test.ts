// The LangGraph-form run calls: onRunCreated on create and wait, the joinStream and cancel options this
// server cannot honour, and the assistant id read as a preset first, else as an entry name. A fake fetch answers.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function server(options: { readonly presets?: readonly string[] } = {}) {
  const calls: { method: string; path: string; search: string; headers: Headers; body: Record<string, unknown> | undefined }[] = [];
  const view = (threadId: string | null) => ({
    id: "r1", status: "succeeded", threadId, entryId: "agent", createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:01.000Z", output: { answer: "done" }
  });
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    // A real fetch rejects an aborted signal before it sends anything.
    if (init?.signal?.aborted === true) throw new DOMException("aborted", "AbortError");
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ method, path: url.pathname, search: url.search, headers, body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined });
    const preset = /^\/studio\/v1\/presets\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && preset !== null) {
      return options.presets?.includes(preset[1]!) === true
        ? json(200, { id: preset[1], name: "P", version: 1 })
        : json(404, { error: { code: "preset_not_found", message: "no such preset" } });
    }
    if (url.pathname.endsWith("/cancel")) return json(200, view("t1"));
    if (method === "GET") return json(200, view("t1"));
    return json(200, view(url.pathname.includes("/threads/") ? "t1" : null));
  };
  return { calls, client: connect("https://agent.example", { token: "tok", fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

describe("onRunCreated on the LangGraph-form create and wait", () => {
  for (const method of ["create", "wait"] as const) {
    it(`runs.${method}(threadId, assistantId, { onRunCreated }) is called once with the run's ids`, async () => {
      const { client } = server({ presets: ["as_1"] });
      const seen: unknown[] = [];
      await client.runs[method]("t1", "as_1", { input: 1, onRunCreated: (run) => { seen.push(run); } });
      expect(seen).toEqual([{ run_id: "r1", thread_id: "t1" }]);
    });
    it(`runs.${method} on a stateless run reports thread_id null`, async () => {
      const { client } = server({ presets: ["as_1"] });
      const seen: unknown[] = [];
      await client.runs[method](null, "as_1", { input: 1, onRunCreated: (run) => { seen.push(run); } });
      expect(seen).toEqual([{ run_id: "r1", thread_id: null }]);
    });
  }
});

describe("joinStream and cancel options this server cannot honour", () => {
  for (const name of ["streamNamespaces", "checkpointId", "onReconnect", "onConnected", "maxReconnectAttempts"]) {
    it(`joinStream(threadId, runId, { ${name} }) is refused by name before any request`, async () => {
      const { client, calls } = server();
      const value = name.startsWith("on") ? () => undefined : name === "maxReconnectAttempts" ? 3 : name === "checkpointId" ? "c1" : [""];
      const stream = client.runs.joinStream("t1", "r1", { [name]: value } as Loose);
      const error = await refusal((async () => { for await (const part of stream) { void part; } })());
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(name);
      expect(calls).toHaveLength(0);
    });
  }

  it("cancel(threadId, runId, wait, action, { signal }) honours the signal", async () => {
    const { client, calls } = server();
    const controller = new AbortController();
    controller.abort();
    await client.runs.cancel("t1", "r1", false, "interrupt", { signal: controller.signal }).then(() => undefined, () => undefined);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("cancel(threadId, runId, wait, action, { reason }) is refused by name before any request", async () => {
    const { client, calls } = server();
    const error = await refusal(client.runs.cancel("t1", "r1", false, "interrupt", { reason: "stop" } as Loose));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("reason");
    expect(calls).toHaveLength(0);
  });
});

describe("the assistant id is a preset, else an entry name", () => {
  it("a preset id is sent as the preset", async () => {
    const { client, calls } = server({ presets: ["as_1"] });
    await client.runs.create("t1", "as_1", { input: 1 });
    expect(calls[0]).toMatchObject({ method: "GET", path: "/studio/v1/presets/as_1" });
    expect(calls[1]!.body).toEqual({ input: 1, preset: { id: "as_1" } });
  });

  it("an id that no preset has is sent as the entry of that name", async () => {
    const { client, calls } = server({ presets: [] });
    await client.runs.wait("t1", "agent", { input: 1 });
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.body).toEqual({ input: 1, entry: "agent" });
  });

  it("the call's own headers ride on the preset read", async () => {
    const { client, calls } = server({ presets: [] });
    await client.runs.create(null, "agent", { input: 1, headers: { "x-trace": "a" } });
    expect(calls[0]!.headers.get("x-trace")).toBe("a");
  });

  it("a preset read that fails for another reason ends the call", async () => {
    const fetch = async (_input: string, init?: RequestInit): Promise<Response> =>
      (init?.method ?? "GET") === "GET" ? json(500, { error: { code: "boom", message: "boom" } }) : json(200, {});
    const client = connect("https://agent.example", { token: "tok", fetch });
    expect((await refusal(client.runs.create("t1", "agent", { input: 1 }))).status).toBe(500);
  });
});
