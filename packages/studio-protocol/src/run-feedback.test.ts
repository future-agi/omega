import { describe, expect, it } from "vitest";
import {
  parseStudioRunFeedback, parseStudioRunFeedbackCreated, parseStudioRunFeedbackDeleted, parseStudioRunFeedbackList, parseStudioRunFeedbackQuery, parseStudioRunFeedbackRequest,
  STUDIO_RUN_FEEDBACK_LIMITS, STUDIO_RUN_FEEDBACK_PROTOCOL
} from "./run-feedback.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { findOperation } from "./conformance/shape-suite.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./conformance/json-schema.js";

const feedback = {
  protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id: "feedback_1", runId: "run-1", key: "thumbs", value: "up", score: 1,
  comment: "Clear answer", correction: null, source: "api", actor: "local", createdAt: "2026-11-16T12:00:00.000Z"
};

describe("run feedback protocol", () => {
  it("parses a key-only item and each optional field, keeping own fields only", () => {
    expect(parseStudioRunFeedbackRequest({ key: "thumbs", value: "up" })).toEqual({ key: "thumbs", value: "up" });
    expect(parseStudioRunFeedbackRequest({ key: "thumbs", score: true })).toEqual({ key: "thumbs", score: true });
    expect(parseStudioRunFeedbackRequest({ key: "thumbs", correction: "text" })).toEqual({ key: "thumbs", correction: "text" });
    expect(parseStudioRunFeedbackRequest({ key: "thumbs", score: null, value: "x" })).toEqual({ key: "thumbs", value: "x" });
    const full = { key: "correctness", score: 0.5, value: true, comment: "ok", correction: { answer: ["b", 2, null] } };
    expect(parseStudioRunFeedbackRequest(full)).toEqual(full);
    for (const value of ["up", 3, false]) expect(parseStudioRunFeedbackRequest({ key: "k", value })).toEqual({ key: "k", value });
  });

  it("enforces bounds at the limit and refuses one past it", () => {
    const { key, comment, value } = STUDIO_RUN_FEEDBACK_LIMITS;
    expect(parseStudioRunFeedbackRequest({ key: "k".repeat(key), comment: "c".repeat(comment), value: "v".repeat(value) })).toBeTruthy();
    expect(key).toBe(128);
    expect(parseStudioRunFeedbackRequest({ key: "k", correction: "c".repeat(STUDIO_RUN_FEEDBACK_LIMITS.correction - 2) })).toBeTruthy();
    for (const body of [{ key: "k".repeat(key + 1), value: 1 }, { key: "k", comment: "c".repeat(comment + 1) }, { key: "k", value: "v".repeat(value + 1) },
      { key: "k", correction: "c".repeat(STUDIO_RUN_FEEDBACK_LIMITS.correction - 1) }]) {
      expect(() => parseStudioRunFeedbackRequest(body)).toThrow();
    }
  });

  it.each([null, [], {}, { key: "" }, { key: " " }, { key: 1 }, { key: "k" }, { key: "k", score: null, value: null }, { key: "k", comment: "" },
    { key: "k", score: NaN }, { key: "k", score: "1" }, { key: "k", value: {} }, { key: "k", value: Infinity }, { key: "k", comment: 1 },
    { key: "k", extra: true }, { key: "k", actor: "someone" }])("refuses malformed feedback requests", (value) => {
    expect(() => parseStudioRunFeedbackRequest(value)).toThrow(expect.objectContaining({ code: "invalid_request", status: 400 }));
  });

  it("ignores inherited fields", () => {
    Object.defineProperty(Object.prototype, "key", { configurable: true, value: "thumbs" });
    try { expect(() => parseStudioRunFeedbackRequest({})).toThrow(); }
    finally { Reflect.deleteProperty(Object.prototype, "key"); }
    Object.defineProperty(Object.prototype, "comment", { configurable: true, value: 5 });
    try { expect(parseStudioRunFeedbackRequest({ key: "k", value: 1 })).toEqual({ key: "k", value: 1 }); }
    finally { Reflect.deleteProperty(Object.prototype, "comment"); }
  });

  it("parses stored items, lists and the delete receipt", () => {
    expect(parseStudioRunFeedback(feedback)).toEqual(feedback);
    const bare = { ...feedback, score: null, value: null, comment: null, correction: null, source: "studio" };
    expect(parseStudioRunFeedback(bare)).toEqual(bare);
    const { score: _s, ...unsent } = feedback;
    expect(() => parseStudioRunFeedback(unsent)).toThrow();
    expect(parseStudioRunFeedback({ ...feedback, score: false, correction: { a: [1] } })).toMatchObject({ score: false, correction: { a: [1] } });
    expect(parseStudioRunFeedbackList({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [feedback, bare], nextCursor: null }))
      .toEqual({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [feedback, bare], nextCursor: null });
    expect(parseStudioRunFeedbackList({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [], nextCursor: "abc" }).nextCursor).toBe("abc");
    const deleted = { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id: "feedback_1", runId: "run-1", deleted: true };
    expect(parseStudioRunFeedbackDeleted(deleted)).toEqual(deleted);
  });

  it.each([
    { ...feedback, protocol: "wrong" }, { ...feedback, id: "" }, { ...feedback, runId: "" }, { ...feedback, actor: "" },
    { ...feedback, key: "" }, { ...feedback, createdAt: "not-a-date" }, { ...feedback, extra: 1 }, { ...feedback, score: "1" }, { ...feedback, source: "other" }, { ...feedback, comment: "" }
  ])("rejects malformed stored feedback", (value) => {
    expect(() => parseStudioRunFeedback(value)).toThrow();
  });

  it("carries the server's mine flag on a reply item, as a boolean only, and never takes it in a request", () => {
    for (const mine of [true, false]) {
      expect(parseStudioRunFeedback({ ...feedback, mine })).toEqual({ ...feedback, mine });
      expect(parseStudioRunFeedbackList({ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [{ ...feedback, mine }], nextCursor: null }).feedback[0]!.mine).toBe(mine);
    }
    expect(Object.hasOwn(parseStudioRunFeedback(feedback), "mine")).toBe(false);
    for (const mine of ["true", 1, null]) expect(() => parseStudioRunFeedback({ ...feedback, mine })).toThrow(expect.objectContaining({ code: "invalid_request" }));
    expect(() => parseStudioRunFeedbackRequest({ key: "k", mine: true })).toThrow(expect.objectContaining({ code: "invalid_request" }));
    const document = studioOpenApiDocument() as StudioJsonSchema;
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedback" }, { ...feedback, mine: true }, document)).toEqual([]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedback" }, { ...feedback, mine: "yes" }, document).length).toBeGreaterThan(0);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedbackRequest" }, { key: "k", mine: true }, document).length).toBeGreaterThan(0);
  });

  it("reads the list query: key, limit 1 to 200 (default 50) and an opaque cursor", () => {
    expect(parseStudioRunFeedbackQuery(new URLSearchParams(""))).toEqual({ limit: 50 });
    expect(parseStudioRunFeedbackQuery(new URLSearchParams("key=thumbs&limit=200&cursor=abc"))).toEqual({ key: "thumbs", limit: 200, cursor: "abc" });
    for (const query of ["limit=0", "limit=201", "limit=x", "limit=1.5", "limit=-1", "limit=1&limit=2", "key=bad%20key", "cursor="]) {
      expect(() => parseStudioRunFeedbackQuery(new URLSearchParams(query))).toThrow(expect.objectContaining({ code: "invalid_request", status: 400 }));
    }
  });

  it("parses the 201 wrapper and refuses a flat item or a wrapper with extras", () => {
    const wrapper = { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: { ...feedback, mine: true } };
    expect(parseStudioRunFeedbackCreated(wrapper)).toEqual(wrapper);
    for (const value of [feedback, { ...wrapper, extra: 1 }, { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL }, { ...wrapper, protocol: "x" }, { ...wrapper, feedback: { ...feedback, key: "" } }]) {
      expect(() => parseStudioRunFeedbackCreated(value)).toThrow();
    }
    const document = studioOpenApiDocument() as StudioJsonSchema;
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedbackCreated" }, wrapper, document)).toEqual([]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedbackCreated" }, feedback, document).length).toBeGreaterThan(0);
  });

  it("bounds how many items one run holds", () => {
    expect(STUDIO_RUN_FEEDBACK_LIMITS).toMatchObject({ items: 1000 });
  });

  it("requires complete list and delete envelopes", () => {
    for (const value of [{ feedback: [] }, { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL }, { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [], nextCursor: null, extra: 1 },
      { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [] }, { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [], nextCursor: "" },
      { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, feedback: [null], nextCursor: null }]) expect(() => parseStudioRunFeedbackList(value)).toThrow();
    for (const value of [{ protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id: "f", runId: "r" }, { protocol: STUDIO_RUN_FEEDBACK_PROTOCOL, id: "f", runId: "r", deleted: false }]) {
      expect(() => parseStudioRunFeedbackDeleted(value)).toThrow();
    }
  });

  it("declares the three Runs operations, the list filters and the serve-mode guards", () => {
    const route = "/studio/v1/runs/run-1/feedback";
    expect(findOperation("post", route)).toMatchObject({ operationId: "addRunFeedback", tag: "Runs" });
    expect(findOperation("get", route)).toMatchObject({ operationId: "listRunFeedback", tag: "Runs" });
    expect(findOperation("delete", `${route}/feedback_1`)).toMatchObject({ operationId: "deleteRunFeedback", tag: "Runs" });
    const document = studioOpenApiDocument() as StudioJsonSchema;
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedback" }, feedback, document)).toEqual([]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedbackRequest" }, { key: "" }, document).length).toBeGreaterThan(0);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunFeedbackRequest" }, { key: "thumbs", value: "up" }, document)).toEqual([]);
    for (const [method, path] of [["get", route], ["post", route], ["delete", `${route}/feedback_1`]] as const) {
      const operation = findOperation(method, path)!;
      expect(operation.responses[401]?.description).toBe("No valid token: open Studio from the link omega dev printed.");
      expect(operation.responses[404]).toBeDefined();
    }
    const names = findOperation("get", "/studio/v1/runs")!.parameters!.map((parameter) => parameter.name);
    expect(names).toEqual(expect.arrayContaining(["feedbackKey", "feedbackValue"]));
  });
});
