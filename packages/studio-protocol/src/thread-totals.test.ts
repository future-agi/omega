import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { STUDIO_OPERATIONS } from "./conformance/openapi.js";
import { STUDIO_THREAD_TOTALS_CAPABILITY, getThreadTotals, type StudioThreadTotals } from "./run-totals.js";

const tokens = { input: 1, output: 2, reasoning: 0, total: 3, reportedCalls: 1 };
const cost = { usd: 0.001, pricedCalls: 1, unpriced: [] };
const body: StudioThreadTotals = { threadId: "thread_1", turns: 2, truncated: false, running: 0, wallMs: 10, agentMs: 8, humanWaitMs: 2, modelCalls: 1, toolCalls: 0, tokens, cost };

describe("thread totals contract", () => {
  it("getThreadTotals is in the OpenAPI document", () => {
    const operation = STUDIO_OPERATIONS.find((item) => item.operationId === "getThreadTotals");
    expect(operation).toMatchObject({ method: "get", path: "/studio/v1/threads/{threadId}/totals" });
    expect(operation!.responses[200]).toMatchObject({ body: "StudioThreadTotals" });
    expect(operation!.responses[404]).toBeDefined();
    const document = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as {
      paths: Record<string, { get?: { operationId?: string } }>;
    };
    expect(document.paths["/studio/v1/threads/{threadId}/totals"]?.get?.operationId).toBe("getThreadTotals");
  });

  it("the StudioThreadTotals schema accepts the totals and refuses a missing or negative number", () => {
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    const ref = { $ref: "#/components/schemas/StudioThreadTotals" };
    expect(validateStudioJsonSchema(ref, body, document)).toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...body, turns: -1 }, document)).not.toEqual([]);
    const { cost: _cost, ...without } = body;
    expect(validateStudioJsonSchema(ref, without, document)).not.toEqual([]);
  });

  it("the schema accepts and requires truncated and running", () => {
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    const ref = { $ref: "#/components/schemas/StudioThreadTotals" };
    expect(validateStudioJsonSchema(ref, { ...body, truncated: true, running: 3 }, document)).toEqual([]);
    const { truncated: _t, ...noTruncated } = body;
    const { running: _r, ...noRunning } = body;
    expect(validateStudioJsonSchema(ref, noTruncated, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(ref, noRunning, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...body, running: -1 }, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...body, truncated: "yes" }, document)).not.toEqual([]);
  });

  it("the capability is named and the client reads the thread's totals", async () => {
    expect(STUDIO_THREAD_TOTALS_CAPABILITY).toBe("thread-totals");
    const seen: string[] = [];
    const result = await getThreadTotals({ send: async (method, path) => { seen.push(`${method} ${path}`); return body as never; } }, "thread/1");
    expect(seen).toEqual(["GET /studio/v1/threads/thread%2F1/totals"]);
    expect(result).toBe(body);
  });
});
