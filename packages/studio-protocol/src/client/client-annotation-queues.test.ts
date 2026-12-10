import { describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioClientOptions } from "./client.js";
import { STUDIO_ANNOTATION_QUEUE_PROTOCOL } from "../annotation-queue.js";

const queue = {
  protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, id: "queue_1", name: "Support", description: null, instructions: null, feedbackKeys: null,
  createdAt: "2026-11-20T10:00:00.000Z", actor: "local", counts: { pending: 2, done: 1 }
};
const response = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, queue }, 201));
  return { fetch, client: new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch }) };
}
const base = "https://studio.invalid/studio/v1/annotation-queues";

describe("StudioClient annotation queues", () => {
  it("creates, lists, reads and deletes with encoded ids", async () => {
    const { client, fetch } = setup();
    expect(await client.annotationQueues.create({ name: "Support" })).toEqual(queue);
    expect(fetch).toHaveBeenLastCalledWith(base, expect.objectContaining({ method: "POST" }));
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, items: [queue], nextCursor: null }));
    expect((await client.annotationQueues.list({ limit: 5, cursor: "a b" })).items).toEqual([queue]);
    expect(fetch).toHaveBeenLastCalledWith(`${base}?limit=5&cursor=a+b`, expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, queue }));
    await client.annotationQueues.get("queue/1");
    expect(fetch).toHaveBeenLastCalledWith(`${base}/queue%2F1`, expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, id: "queue_1", deleted: true }));
    await client.annotationQueues.delete("queue_1", { force: true });
    expect(fetch).toHaveBeenLastCalledWith(`${base}/queue_1?force=true`, expect.objectContaining({ method: "DELETE" }));
  });

  it("adds runs, lists items by status, and claims (null on 204)", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, added: 1, skipped: [{ runId: "r2", reason: "not_found" }] }));
    expect((await client.annotationQueues.addRuns("queue_1", ["r1", "r2"])).skipped).toHaveLength(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ runIds: ["r1", "r2"] });
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, items: [], nextCursor: null }));
    await client.annotationQueues.listItems("queue_1", { status: "pending" });
    expect(fetch).toHaveBeenLastCalledWith(`${base}/queue_1/items?status=pending`, expect.objectContaining({ method: "GET" }));
    fetch.mockResolvedValueOnce(response(null, 204));
    expect(await client.annotationQueues.claim("queue_1")).toBeNull();
    expect(fetch).toHaveBeenLastCalledWith(`${base}/queue_1/next`, expect.objectContaining({ method: "POST" }));
    fetch.mockResolvedValueOnce(response(null, 204));
    await client.annotationQueues.claim("queue_1", { skip: ["i 1", "i2"] });
    expect(fetch).toHaveBeenLastCalledWith(`${base}/queue_1/next?skip=i%201&skip=i2`, expect.objectContaining({ method: "POST" }));
    fetch.mockResolvedValueOnce(response(null, 204));
    await client.annotationQueues.claim("queue_1", { item: "i/3" });
    expect(fetch).toHaveBeenLastCalledWith(`${base}/queue_1/next?item=i%2F3`, expect.objectContaining({ method: "POST" }));
  });

  it("reviews with the Studio source header and validates before sending", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, item: { id: "i1" }, feedback: [] }));
    await client.annotationQueues.review("queue_1", "i1", { feedback: [{ key: "correctness", score: 1 }], note: "ok" }, { source: "studio" });
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("x-omega-feedback-source")).toBe("studio");
    expect(fetch.mock.calls[0]?.[0]).toBe(`${base}/queue_1/items/i1/review`);
    fetch.mockClear();
    await expect(client.annotationQueues.review("queue_1", "i1", { feedback: [] })).rejects.toThrow();
    await expect(client.annotationQueues.create({ name: "" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an answer without the protocol name and keeps refusals", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ queue }));
    await expect(client.annotationQueues.get("queue_1")).rejects.toThrow();
    fetch.mockResolvedValueOnce(response({ error: { code: "queue_not_empty", message: "still pending" } }, 409));
    await expect(client.annotationQueues.delete("queue_1")).rejects.toMatchObject({ status: 409, code: "queue_not_empty", message: "still pending" });
    fetch.mockResolvedValueOnce(response({ error: { code: "item_claimed", message: "held" } }, 409));
    await expect(client.annotationQueues.review("queue_1", "i1", { feedback: [{ key: "k", value: "v" }] })).rejects.toMatchObject({ code: "item_claimed" });
  });
});
