import { describe, expect, it } from "vitest";
import {
  parseStudioAnnotationQueueAddRequest, parseStudioAnnotationQueueClaimQuery, parseStudioAnnotationQueueForce, parseStudioAnnotationQueueQuery, parseStudioAnnotationQueueRequest,
  parseStudioAnnotationQueueReviewRequest, STUDIO_ANNOTATION_QUEUE_LIMITS, STUDIO_ANNOTATION_QUEUE_PROTOCOL
} from "./annotation-queue.js";
import { StudioProtocolError } from "./errors.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { checkResponse, findOperation } from "./conformance/shape-suite.js";

const refusal = (run: () => unknown, status: number, path: string) => {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(StudioProtocolError);
    expect((error as StudioProtocolError).status).toBe(status);
    expect((error as StudioProtocolError).details).toEqual({ path });
    return;
  }
  throw new Error("expected a refusal");
};

describe("annotation queue protocol", () => {
  it("names the protocol and parses a queue body keeping only the fields sent", () => {
    expect(STUDIO_ANNOTATION_QUEUE_PROTOCOL).toBe("studio-annotation-queue/1");
    expect(parseStudioAnnotationQueueRequest({ name: "Weekly review" })).toEqual({ name: "Weekly review" });
    const full = { name: "a".repeat(128), description: "d".repeat(2000), instructions: "i".repeat(10_000), feedbackKeys: ["correctness", "thumbs"] };
    expect(parseStudioAnnotationQueueRequest(full)).toEqual(full);
  });

  it("refuses a queue body past a bound, with an unknown field or with a bad name or key", () => {
    refusal(() => parseStudioAnnotationQueueRequest({ name: "a".repeat(129) }), 400, "$.name");
    refusal(() => parseStudioAnnotationQueueRequest({ name: " lead" }), 400, "$.name");
    refusal(() => parseStudioAnnotationQueueRequest({}), 400, "$.name");
    refusal(() => parseStudioAnnotationQueueRequest({ name: "q", extra: 1 }), 400, "$.extra");
    refusal(() => parseStudioAnnotationQueueRequest({ name: "q", description: "d".repeat(2001) }), 400, "$.description");
    refusal(() => parseStudioAnnotationQueueRequest({ name: "q", instructions: "i".repeat(10_001) }), 400, "$.instructions");
    refusal(() => parseStudioAnnotationQueueRequest({ name: "q", feedbackKeys: Array.from({ length: 21 }, (_, i) => `k${i}`) }), 400, "$.feedbackKeys");
    refusal(() => parseStudioAnnotationQueueRequest({ name: "q", feedbackKeys: ["bad key"] }), 400, "$.feedbackKeys[0]");
  });

  it("takes 1 to 100 run ids and refuses none or 101", () => {
    expect(parseStudioAnnotationQueueAddRequest({ runIds: ["a", "b", "a"] })).toEqual({ runIds: ["a", "b"] });
    expect(parseStudioAnnotationQueueAddRequest({ runIds: Array.from({ length: 100 }, (_, i) => `r${i}`) }).runIds).toHaveLength(100);
    refusal(() => parseStudioAnnotationQueueAddRequest({ runIds: [] }), 400, "$.runIds");
    refusal(() => parseStudioAnnotationQueueAddRequest({ runIds: Array.from({ length: 101 }, (_, i) => `r${i}`) }), 400, "$.runIds");
    refusal(() => parseStudioAnnotationQueueAddRequest({ runIds: [1] }), 400, "$.runIds[0]");
  });

  it("parses a review: 1 to 20 feedback items, a note, and a 422 naming the invalid item", () => {
    expect(parseStudioAnnotationQueueReviewRequest({ feedback: [{ key: "thumbs", value: "up" }], note: "ok" })).toEqual({ feedback: [{ key: "thumbs", value: "up" }], note: "ok" });
    refusal(() => parseStudioAnnotationQueueReviewRequest({ feedback: [] }), 400, "$.feedback");
    refusal(() => parseStudioAnnotationQueueReviewRequest({ feedback: Array.from({ length: 21 }, () => ({ key: "k", value: 1 })) }), 400, "$.feedback");
    refusal(() => parseStudioAnnotationQueueReviewRequest({ feedback: [{ key: "k", value: 1 }], note: "n".repeat(10_001) }), 400, "$.note");
    refusal(() => parseStudioAnnotationQueueReviewRequest({ feedback: [{ key: "k", value: 1 }, { key: "bad key" }] }), 422, "$.feedback[1].key");
    refusal(() => parseStudioAnnotationQueueReviewRequest({ feedback: [{ key: "k" }] }), 422, "$.feedback[0]");
  });

  it("pages with limit 1 to 200 (default 50), an opaque cursor and an item status", () => {
    expect(parseStudioAnnotationQueueQuery(new URLSearchParams())).toEqual({ limit: STUDIO_ANNOTATION_QUEUE_LIMITS.defaultPage });
    expect(parseStudioAnnotationQueueQuery(new URLSearchParams("limit=200&cursor=abc"))).toEqual({ limit: 200, cursor: "abc" });
    expect(parseStudioAnnotationQueueQuery(new URLSearchParams("status=done"), ["limit", "cursor", "status"])).toEqual({ limit: 50, status: "done" });
    for (const bad of ["limit=0", "limit=201", "limit=x", "limit=1&limit=2", "cursor="]) {
      expect(() => parseStudioAnnotationQueueQuery(new URLSearchParams(bad))).toThrow(StudioProtocolError);
    }
    expect(() => parseStudioAnnotationQueueQuery(new URLSearchParams("status=done"))).toThrow(StudioProtocolError);
    expect(() => parseStudioAnnotationQueueQuery(new URLSearchParams("status=open"), ["limit", "cursor", "status"])).toThrow(StudioProtocolError);
  });

  it("reads force as true or false only", () => {
    expect(parseStudioAnnotationQueueForce(new URLSearchParams())).toBe(false);
    expect(parseStudioAnnotationQueueForce(new URLSearchParams("force=true"))).toBe(true);
    expect(parseStudioAnnotationQueueForce(new URLSearchParams("force=false"))).toBe(false);
    expect(() => parseStudioAnnotationQueueForce(new URLSearchParams("force=1"))).toThrow(StudioProtocolError);
  });

  it("declares the nine operations in the OpenAPI document with the contract's paths and statuses", () => {
    const document = studioOpenApiDocument();
    const rows: Array<[string, string, string, string[]]> = [
      ["post", "/studio/v1/annotation-queues", "createAnnotationQueue", ["201", "400", "401", "403", "409", "413", "422"]],
      ["get", "/studio/v1/annotation-queues", "listAnnotationQueues", ["200", "400", "401", "403"]],
      ["get", "/studio/v1/annotation-queues/q1", "getAnnotationQueue", ["200", "401", "403", "404"]],
      ["delete", "/studio/v1/annotation-queues/q1", "deleteAnnotationQueue", ["200", "400", "401", "403", "404", "409", "422"]],
      ["post", "/studio/v1/annotation-queues/q1/items", "addAnnotationQueueItems", ["200", "400", "401", "403", "404", "409", "413", "422"]],
      ["get", "/studio/v1/annotation-queues/q1/items", "listAnnotationQueueItems", ["200", "400", "401", "403", "404"]],
      ["post", "/studio/v1/annotation-queues/q1/next", "claimAnnotationQueueItem", ["200", "204", "400", "401", "403", "404", "409", "422"]],
      ["post", "/studio/v1/annotation-queues/q1/items/i1/review", "reviewAnnotationQueueItem", ["200", "400", "401", "403", "404", "409", "413", "422"]],
      ["delete", "/studio/v1/annotation-queues/q1/items/i1", "removeAnnotationQueueItem", ["200", "401", "403", "404", "409", "422"]]
    ];
    for (const [method, path, operationId, statuses] of rows) {
      const operation = findOperation(method as "get", path);
      expect(operation?.operationId, `${method} ${path}`).toBe(operationId);
      expect(Object.keys(operation!.responses).sort(), operationId).toEqual(statuses);
    }
    expect(JSON.stringify(document)).toContain("\"/studio/v1/annotation-queues/{queueId}/next\"");
  });

  it("checks a queue answer against the document and accepts an empty 204 only without a body", () => {
    const document = studioOpenApiDocument();
    const queue = {
      protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, id: "queue_1", name: "Weekly", description: null, instructions: null, feedbackKeys: null,
      createdAt: "2026-11-20T10:00:00.000Z", actor: "local", counts: { pending: 0, done: 0 }
    };
    expect(checkResponse(document, "post", "/studio/v1/annotation-queues", 201, "application/json", JSON.stringify({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, queue })).ok).toBe(true);
    expect(checkResponse(document, "get", "/studio/v1/annotation-queues/queue_1", 200, "application/json",
      JSON.stringify({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, queue: { ...queue, counts: null } })).ok).toBe(true);
    expect(checkResponse(document, "get", "/studio/v1/annotation-queues/queue_1", 200, "application/json",
      JSON.stringify({ protocol: STUDIO_ANNOTATION_QUEUE_PROTOCOL, queue: { ...queue, extra: 1 } })).ok).toBe(false);
    expect(checkResponse(document, "post", "/studio/v1/annotation-queues/queue_1/next", 204, "", "").ok).toBe(true);
    expect(checkResponse(document, "post", "/studio/v1/annotation-queues/queue_1/next", 204, "application/json", "{}").ok).toBe(false);
  });
});

describe("parseStudioAnnotationQueueClaimQuery", () => {
  it("reads repeated skip ids and one item id", () => {
    expect(parseStudioAnnotationQueueClaimQuery(new URLSearchParams())).toEqual({ skip: [] });
    expect(parseStudioAnnotationQueueClaimQuery(new URLSearchParams("skip=a&skip=b&skip=a"))).toEqual({ skip: ["a", "b"] });
    expect(parseStudioAnnotationQueueClaimQuery(new URLSearchParams("item=x"))).toEqual({ skip: [], item: "x" });
  });
  it("refuses unknown names, an empty id, both item and skip, a repeated item and more than 100 skips", () => {
    for (const bad of ["other=1", "skip=", "item=", "item=a&skip=b", "item=a&item=b", Array.from({ length: 101 }, (_, n) => `skip=s${n}`).join("&")]) {
      expect(() => parseStudioAnnotationQueueClaimQuery(new URLSearchParams(bad)), bad).toThrow();
    }
  });
});
