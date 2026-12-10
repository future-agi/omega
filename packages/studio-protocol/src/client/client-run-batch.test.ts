// RED first: a real StudioClient over a fake fetch; nothing here imports new source.
import { describe, expect, it } from "vitest";
import { StudioClient } from "./client.js";

const TOKEN = "A".repeat(42) + "_";
const requests = [{ entry: "router", input: { q: "a" } }, { entry: "router", input: { q: "b" } }];

function recording() {
  const seen: Array<{ url: string; method: string | undefined; headers: Headers; body: unknown }> = [];
  const client = new StudioClient({ baseUrl: "http://127.0.0.1:4190/", token: TOKEN, fetch: async (input, init) => {
    seen.push({ url: String(input), method: init?.method, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as unknown });
    return new Response(JSON.stringify({ runs: [{ id: "run-1", status: "queued" }, { id: "run-2", status: "queued" }] }), { status: 200 });
  } });
  return { seen, client };
}
type Batching = { runBatch(requests: unknown, options?: { idempotencyKey?: string }): Promise<{ runs: Array<{ id: string }> }> };

describe("Studio client runBatch", () => {
  it("runBatch posts every request to /studio/v1/runs/batch with the idempotency key and returns the runs in order", async () => {
    const { seen, client } = recording();
    const result = await (client as unknown as Batching).runBatch(requests, { idempotencyKey: "k-1" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("http://127.0.0.1:4190/studio/v1/runs/batch");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.body).toEqual({ runs: requests });
    expect(seen[0]!.headers.get("idempotency-key")).toBe("k-1");
    expect(seen[0]!.headers.has("prefer")).toBe(false);
    expect(result.runs.map((run) => run.id)).toEqual(["run-1", "run-2"]);
    // With no key, no idempotency-key header is sent.
    await (client as unknown as Batching).runBatch(requests);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.headers.has("idempotency-key")).toBe(false);
    expect(seen[1]!.headers.has("prefer")).toBe(false);
  });
});
