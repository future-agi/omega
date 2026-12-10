// threads.updateState takes LangGraph's checkpoint selector: `{ checkpoint: { checkpoint_id } }`, mapped to the
// request's checkpointId. Deterministic HTTP fixtures only; a refused selector sends no request.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const PATH = "/studio/v1/threads/t%201/state";

function recorder() {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ path: url.slice(BASE.length), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
    return new Response(JSON.stringify({ run: { id: "r2" }, plan: {}, state: {} }), { status: 201, headers: { "content-type": "application/json" } });
  };
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}

const update = (client: ReturnType<typeof connect>, options: unknown) =>
  client.threads.updateState("t 1", { answer: "edited" }, options as never);

describe("threads.updateState checkpoint selector", () => {
  it("maps checkpoint.checkpoint_id and checkpoint.checkpointId to checkpointId", async () => {
    const { client, calls } = recorder();
    await update(client, { checkpoint: { checkpoint_id: "c2" } });
    await update(client, { checkpoint: { checkpointId: "c3" } });
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", PATH, { values: { answer: "edited" }, checkpointId: "c2" }],
      ["POST", PATH, { values: { answer: "edited" }, checkpointId: "c3" }]
    ]);
  });

  it("accepts an empty checkpoint_ns and keeps the other options", async () => {
    const { client, calls } = recorder();
    await update(client, { checkpoint: { checkpoint_id: "c2", checkpoint_ns: "" }, asNode: "draft", reason: "shorter" });
    expect(calls.map(({ body }) => body)).toEqual([{ values: { answer: "edited" }, asNode: "draft", checkpointId: "c2", reason: "shorter" }]);
  });

  it("accepts checkpoint and checkpointId when they name the same checkpoint", async () => {
    const { client, calls } = recorder();
    await update(client, { checkpointId: "c2", checkpoint: { checkpoint_id: "c2" } });
    expect(calls.map(({ body }) => body)).toEqual([{ values: { answer: "edited" }, checkpointId: "c2" }]);
  });

  it("sends the same request as before when no checkpoint selector is given", async () => {
    const { client, calls } = recorder();
    await update(client, { checkpointId: "c2" });
    await update(client, {});
    await update(client, undefined);
    expect(calls.map(({ body }) => body)).toEqual([
      { values: { answer: "edited" }, checkpointId: "c2" }, { values: { answer: "edited" } }, { values: { answer: "edited" } }
    ]);
  });

  const refused: [string, unknown][] = [
    ["a conflict with checkpointId", { checkpointId: "c1", checkpoint: { checkpoint_id: "c2" } }],
    ["two different ids inside the selector", { checkpoint: { checkpoint_id: "c1", checkpointId: "c2" } }],
    ["a namespace that is not a string", { checkpoint: { checkpoint_id: "c2", checkpoint_ns: 1 } }],
    ["an unknown key", { checkpoint: { checkpoint_id: "c2", junk: "t" } }],
    ["an empty selector", { checkpoint: {} }],
    ["a namespace with no id", { checkpoint: { checkpoint_ns: "" } }],
    ["a blank id", { checkpoint: { checkpoint_id: "  " } }],
    ["a non-string id", { checkpoint: { checkpoint_id: 7 } }],
    ["a selector that is not an object", { checkpoint: "c2" }],
    ["a selector that is null", { checkpoint: null }],
    ["a blank checkpointId", { checkpointId: " " }],
    ["a checkpointId that is not a string", { checkpointId: 3 }],
    ["a selector with an accessor", { checkpoint: Object.defineProperty({}, "checkpoint_id", { enumerable: true, get: () => "c2" }) }]
  ];
  for (const [name, options] of refused) {
    it(`refuses ${name} before any request`, async () => {
      const { client, calls } = recorder();
      await expect(update(client, options)).rejects.toSatisfy((error: unknown) => error instanceof RemoteAgentError && error.code === "invalid_request");
      expect(calls).toEqual([]);
    });
  }

  it("reads the selector once, so a changing value cannot send one id and check another", async () => {
    const { client, calls } = recorder();
    let reads = 0;
    const options = new Proxy({ checkpoint: { checkpoint_id: "c2" } }, {
      get: (target, key) => { if (key === "checkpoint") reads += 1; return Reflect.get(target, key); }
    });
    await update(client, options);
    expect(reads).toBe(1);
    expect(calls.map(({ body }) => body)).toEqual([{ values: { answer: "edited" }, checkpointId: "c2" }]);
  });
});
