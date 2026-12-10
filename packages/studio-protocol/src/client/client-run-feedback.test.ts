import { describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError, type StudioClientOptions } from "./client.js";
import { STUDIO_RUN_FEEDBACK_PROTOCOL } from "../run-feedback.js";

const feedback = {
  protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id: "feedback_1", runId: "run-1", key: "thumbs", value: "up", score: null, comment: null, correction: null, source: "api",
  actor: "local", createdAt: "2026-11-16T12:00:00.000Z"
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback }, 201));
  return { fetch, client: new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch }) };
}

describe("StudioClient run feedback", () => {
  it("adds, lists and deletes feedback with encoded ids", async () => {
    const { client, fetch } = setup();
    const id = "run/with ?#%é", base = `https://studio.invalid/studio/v1/runs/${encodeURIComponent(id)}/feedback`;
    expect(await client.addRunFeedback(id, { key: "thumbs", value: "up" })).toEqual(feedback);
    expect(fetch).toHaveBeenLastCalledWith(base, expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ key: "thumbs", value: "up" });
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [feedback], nextCursor: null }));
    expect(await client.listRunFeedback(id)).toEqual({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [feedback], nextCursor: null });
    expect(fetch).toHaveBeenLastCalledWith(base, expect.objectContaining({ method: "GET" }));
    const deleted = { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id: "feedback/1", runId: id, deleted: true };
    fetch.mockResolvedValueOnce(response(deleted));
    expect(await client.deleteRunFeedback(id, "feedback/1")).toEqual(deleted);
    expect(fetch).toHaveBeenLastCalledWith(`${base}/${encodeURIComponent("feedback/1")}`, expect.objectContaining({ method: "DELETE" }));
  });

  it("validates before sending and rejects malformed successes", async () => {
    const { client, fetch } = setup();
    await expect(client.addRunFeedback("run-1", { key: "" })).rejects.toThrow();
    await expect(client.addRunFeedback("run-1", { key: "thumbs" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: { ...feedback, actor: 1 } }, 201));
    await expect(client.addRunFeedback("run-1", { key: "thumbs" })).rejects.toThrow();
    fetch.mockResolvedValueOnce(response(feedback, 201));
    await expect(client.addRunFeedback("run-1", { key: "thumbs", value: 1 })).rejects.toThrow();
    fetch.mockResolvedValueOnce(response({ feedback: [] }));
    await expect(client.listRunFeedback("run-1")).rejects.toThrow();
    fetch.mockResolvedValueOnce(response({ deleted: true }));
    await expect(client.deleteRunFeedback("run-1", "feedback_1")).rejects.toThrow();
  });

  it.each([[404, "not_found"], [403, "forbidden"], [400, "invalid_request"], [409, "feedback_limit"]])("preserves refusal %s %s", async (status, code) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ error: { code, message: "refused" } }, Number(status)));
    await expect(client.deleteRunFeedback("run-1", "feedback_1")).rejects.toMatchObject({ status, code, message: "refused" });
  });

  it("sends the source and Idempotency-Key on a write, and the key, limit and cursor on a list", async () => {
    const { client, fetch } = setup();
    await client.addRunFeedback("run-1", { key: "thumbs", correction: { a: 1 } }, { source: "studio", idempotencyKey: "retry-1" });
    const sent = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect([sent.get("x-omega-feedback-source"), sent.get("idempotency-key")]).toEqual(["studio", "retry-1"]);
    await client.addRunFeedback("run-1", { key: "thumbs", value: 1 });
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).has("x-omega-feedback-source")).toBe(false);
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [feedback], nextCursor: "next" }));
    expect((await client.listRunFeedback("run-1", { key: "a b", limit: 2, cursor: "c/d" })).nextCursor).toBe("next");
    expect(String(fetch.mock.calls[2]?.[0])).toBe("https://studio.invalid/studio/v1/runs/run-1/feedback?key=a%20b&limit=2&cursor=c%2Fd");
  });

  it("sends the feedback filters on listRuns", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ runs: [], total: 0, nextOffset: null }));
    await client.listRuns({ feedbackKey: "thumbs", feedbackValue: "up", limit: 5 });
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get("feedbackKey")).toBe("thumbs");
    expect(url.searchParams.get("feedbackValue")).toBe("up");
  });

  it("reads a run file by run id and index, with the id encoded", async () => {
    const { client, fetch } = setup();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255]);
    fetch.mockResolvedValueOnce(new Response(bytes, { status: 200, headers: {
      "content-type": "image/png", "content-disposition": "attachment; filename=\"chart.png\"; filename*=UTF-8''chart%20%C3%A9.png" } }));
    const id = "run/with ?#%é";
    const file = await client.getRunFile(id, 3);
    expect(fetch).toHaveBeenLastCalledWith(`https://studio.invalid/studio/v1/runs/${encodeURIComponent(id)}/files/3`, expect.objectContaining({ method: "GET" }));
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer fixture");
    expect(file).toEqual({ name: "chart é.png", mediaType: "image/png", data: bytes });
  });

  it("falls back to the plain filename and the octet-stream type", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200, headers: { "content-disposition": "attachment; filename=\"a.bin\"" } }));
    expect(await client.getRunFile("run-1", 0)).toMatchObject({ name: "a.bin", mediaType: "application/octet-stream" });
  });

  it.each([[404, "not_found", "Not found"], [404, "run_file_not_served", "File 10 of this run is not served: the output has more than 10 files."]])("throws StudioClientError on %s %s", async (status, code, message) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ error: { code, message } }, Number(status)));
    await expect(client.getRunFile("run-1", 1)).rejects.toBeInstanceOf(StudioClientError);
    fetch.mockResolvedValueOnce(response({ error: { code, message } }, Number(status)));
    await expect(client.getRunFile("run-1", 1)).rejects.toMatchObject({ status, code, message });
  });
});
