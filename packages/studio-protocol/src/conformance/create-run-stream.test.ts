import { describe, expect, it } from "vitest";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";
import { findOperation } from "./shape-suite.js";

for (const [operationId, original, route] of [
  ["createRunStream", "createRun", "/studio/v1/runs/stream"],
  ["createThreadRunStream", "createThreadRun", "/studio/v1/threads/thread/runs/stream"]
] as const) describe(operationId, () => {
  it("declares the original request body, existing stream selectors and every start refusal", () => {
    const operation = findOperation("post", route)!;
    const create = STUDIO_OPERATIONS.find(item => item.operationId === original)!;
    const stream = STUDIO_OPERATIONS.find(item => item.operationId === "streamRun")!;
    expect(operation.operationId).toBe(operationId);
    expect(operation.requestBody).toBe(create.requestBody);
    expect(operation.tag).toBe(create.tag);
    expect(operation.responses[200]?.body).toBe("events");
    expect(Object.keys(operation.responses).map(Number).sort((a, b) => a - b)).toEqual([200, 400, 401, 403, 404, 409, 413, 422, 503]);
    for (const name of ["Last-Event-ID", "streamMode", "subgraphs"]) {
      expect(operation.parameters.find(parameter => parameter.name === name)).toEqual(stream.parameters.find(parameter => parameter.name === name));
    }
    expect(operation.parameters.find(parameter => parameter.name === "Idempotency-Key"))
      .toEqual(create.parameters.find(parameter => parameter.name === "Idempotency-Key"));
    expect(operation.summary).toContain("Location");
    expect(operation.summary).toContain("studio-receipt-id");
    expect(findOperation("get", route)?.operationId).not.toBe(operationId);
  });

  it("renders SSE success and JSON refusals in OpenAPI with the same request schema", () => {
    const operation = findOperation("post", route)!;
    const doc = studioOpenApiDocument() as { paths: Record<string, { post: {
      requestBody: { content: Record<string, { schema: { $ref: string } }> };
      responses: Record<string, { content: Record<string, unknown> }>;
    } }> };
    const post = doc.paths[operation.path]!.post;
    // A thread run (and its stream) also takes LangGraph's Command for the thread's waiting run.
    const body = route.includes("/threads/") ? "StudioThreadRunRequest" : "StudioEntryRunRequest";
    expect(post.requestBody.content["application/json"]!.schema.$ref).toBe(`#/components/schemas/${body}`);
    expect(Object.keys(post.responses[200]!.content)).toEqual(["text/event-stream"]);
    for (const status of [400, 401, 403, 404, 409, 413, 422, 503]) expect(Object.keys(post.responses[status]!.content)).toEqual(["application/json"]);
  });
});
