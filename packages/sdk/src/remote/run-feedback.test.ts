// Run feedback from code: the studio-run-feedback/1 routes over the remote client, with no server and no model.
import { describe, expect, it } from "vitest";
import { connect } from "./client.js";
import { RemoteAgentError } from "./errors.js";
import type { RemoteFetch } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token-feedback-0123456789";
const RUN_ID = "run /café?#%";
const RUN_PATH = "/studio/v1/runs/run%20%2Fcaf%C3%A9%3F%23%25/feedback";
const ITEM = {
  protocol: "studio-run-feedback/1", id: "fb_1", runId: RUN_ID, key: "correctness", score: 1, value: null, comment: "Right answer.",
  correction: null, source: "api", actor: "operator", createdAt: "2026-11-15T10:00:00.000Z", mine: true
};

interface Call { readonly url: string; readonly method: string; readonly headers: Headers; readonly body: unknown; readonly init: RequestInit | undefined }
function recorder(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: RemoteFetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, init });
    return answer();
  };
  return { calls, fetch };
}
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

// A structural view lets these tests compile against the previous client and fail on the missing methods at runtime.
interface FeedbackMethods {
  create(runId: string, request: object, options?: object): Promise<unknown>;
  list(runId: string, options?: object): Promise<unknown>;
  delete(runId: string, feedbackId: string, options?: object): Promise<unknown>;
}
const feedback = (fetch: RemoteFetch): FeedbackMethods => (connect(BASE, { token: TOKEN, fetch }).runs as unknown as { feedback: FeedbackMethods }).feedback;

async function refusal(operation: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await operation(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("Expected a RemoteAgentError");
}

describe("run feedback", () => {
  it("creates feedback with one POST and returns the stored item", async () => {
    const { calls, fetch } = recorder(() => json(201, { protocol: "studio-run-feedback/1", feedback: ITEM }));
    const stored = await feedback(fetch).create(RUN_ID, { key: "correctness", score: 1, comment: "Right answer." });
    expect(stored).toEqual(ITEM);
    expect(calls).toHaveLength(1);
    expect([calls[0]!.url, calls[0]!.method, calls[0]!.body]).toEqual([BASE + RUN_PATH, "POST", { key: "correctness", score: 1, comment: "Right answer." }]);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.headers.get("idempotency-key")).toBeNull();
  });

  it("accepts a boolean score, a value and a correction, and sends the caller's idempotency key", async () => {
    const { calls, fetch } = recorder(() => json(201, { protocol: "studio-run-feedback/1", feedback: ITEM }));
    const controller = new AbortController();
    await feedback(fetch).create(RUN_ID, { key: "thumbs", score: false, value: "down", correction: { answer: "Fixed." } },
      { idempotencyKey: "fb-key-1", signal: controller.signal });
    expect(calls[0]!.body).toEqual({ key: "thumbs", score: false, value: "down", correction: { answer: "Fixed." } });
    expect(calls[0]!.headers.get("idempotency-key")).toBe("fb-key-1");
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it("treats a null score as not sent, as the server and the Python client do", async () => {
    const { calls, fetch } = recorder(() => json(201, { protocol: "studio-run-feedback/1", feedback: ITEM }));
    await feedback(fetch).create(RUN_ID, { key: "notes", score: null, comment: "Looks fine." });
    expect(calls[0]!.body).toEqual({ key: "notes", comment: "Looks fine." });
  });

  it("lists a run's feedback with the key, limit and cursor in the query", async () => {
    const page = { protocol: "studio-run-feedback/1", feedback: [ITEM], nextCursor: "c2" };
    const { calls, fetch } = recorder(() => json(200, page));
    expect(await feedback(fetch).list(RUN_ID, { key: "correctness", limit: 10, cursor: "c1" })).toEqual(page);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe(`${BASE}${RUN_PATH}?key=correctness&limit=10&cursor=c1`);
  });

  it("lists with no query when no option is given", async () => {
    const { calls, fetch } = recorder(() => json(200, { protocol: "studio-run-feedback/1", feedback: [], nextCursor: null }));
    await feedback(fetch).list(RUN_ID);
    expect(calls[0]!.url).toBe(BASE + RUN_PATH);
  });

  it("deletes one item by id with the idempotency key and returns the server's answer", async () => {
    const gone = { protocol: "studio-run-feedback/1", id: "fb 1", runId: RUN_ID, deleted: true };
    const { calls, fetch } = recorder(() => json(200, gone));
    expect(await feedback(fetch).delete(RUN_ID, "fb 1", { idempotencyKey: "rm-key-1" })).toEqual(gone);
    expect([calls[0]!.method, calls[0]!.url]).toEqual(["DELETE", `${BASE}${RUN_PATH}/fb%201`]);
    expect(calls[0]!.headers.get("idempotency-key")).toBe("rm-key-1");
  });

  it.each([
    ["a missing key", { score: 1 }, "key"],
    ["a key with a space", { key: "bad key", score: 1 }, "key"],
    ["a key over 128 characters", { key: "a".repeat(129), score: 1 }, "key"],
    ["a score that is not finite", { key: "k", score: Number.NaN }, "score"],
    ["a string score", { key: "k", score: "1" }, "score"],
    ["no score, value, comment or correction", { key: "k" }, "score"],
    ["an empty comment", { key: "k", comment: "" }, "comment"],
    ["a comment over 10000 characters", { key: "k", comment: "x".repeat(10_001) }, "comment"],
    ["an unknown field", { key: "k", score: 1, tags: ["a"] }, "tags"]
  ])("refuses %s before sending, and the message names the field", async (_name, body, field) => {
    const { calls, fetch } = recorder(() => json(201, { protocol: "studio-run-feedback/1", feedback: ITEM }));
    const error = await refusal(() => feedback(fetch).create(RUN_ID, body));
    expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    expect(error.message).toContain(field);
    expect(calls).toHaveLength(0);
  });

  it("refuses an empty run id, an empty feedback id and a limit outside 1 to 200 before sending", async () => {
    const { calls, fetch } = recorder(() => json(200, {}));
    const resource = feedback(fetch);
    for (const operation of [
      () => resource.create("", { key: "k", score: 1 }), () => resource.list(""), () => resource.delete("", "fb_1"), () => resource.delete(RUN_ID, ""),
      () => resource.list(RUN_ID, { limit: 0 }), () => resource.list(RUN_ID, { limit: 201 }), () => resource.list(RUN_ID, { key: "bad key" })
    ]) {
      const error = await refusal(operation);
      expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    }
    expect(calls).toHaveLength(0);
  });

  it.each([
    [401, "unauthorized", "token"], [403, "forbidden", "permission"], [404, "run_not_found", "run"]
  ])("maps a %i answer to a RemoteAgentError that says what to do and holds no token", async (status, code, hint) => {
    const { fetch } = recorder(() => json(status, { error: { code, message: `${hint} problem: ${TOKEN}` } }));
    for (const operation of [(r: FeedbackMethods) => r.create(RUN_ID, { key: "k", score: 1 }), (r: FeedbackMethods) => r.list(RUN_ID), (r: FeedbackMethods) => r.delete(RUN_ID, "fb_1")]) {
      const error = await refusal(() => operation(feedback(fetch)));
      expect([error.status, error.code]).toEqual([status, code]);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error.details ?? {})).not.toContain(TOKEN);
    }
  });
});
