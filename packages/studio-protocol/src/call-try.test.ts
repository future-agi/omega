// Try this call's request shape, its starting point, the setting a try makes, and a fork that names a setting: what
// parses, and what is refused with the field named.
import { describe, expect, it } from "vitest";
import {
  parseStudioCallTryRequest, STUDIO_CALL_TRY_COMPONENT_SCHEMAS, STUDIO_CALL_TRY_MESSAGE_LIMIT, studioTriedSettingConfig, type StudioCallTryStart
} from "./call-try.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { StudioProtocolError } from "./errors.js";
import { parseStudioForkRequest } from "./fork.js";
import { STUDIO_TRACE_TREE_COMPONENT_SCHEMAS } from "./trace-tree.js";

const refusal = (read: () => unknown): { field: unknown; status: number } => {
  try { read(); } catch (error) {
    if (error instanceof StudioProtocolError) return { field: error.details?.field, status: error.status };
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("a try request", () => {
  it("parses an empty try (the call as recorded) and a changed one", () => {
    expect(parseStudioCallTryRequest({})).toEqual({});
    const changed = {
      model: "openrouter:google/gemini-3.5-flash", temperature: null, tools: ["lookup_order"],
      messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Where is A-1003?" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "lookup_order" }] }, { role: "tool", content: "{}", toolCallId: "c1" }]
    };
    expect(parseStudioCallTryRequest(changed)).toEqual(changed);
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryRequest" }, changed, document)).toEqual([]);
  });

  it("refuses what it cannot send, naming the field", () => {
    expect(refusal(() => parseStudioCallTryRequest([]))).toEqual({ field: "body", status: 400 });
    expect(refusal(() => parseStudioCallTryRequest({ prompt: "x" }))).toEqual({ field: "prompt", status: 400 });
    expect(refusal(() => parseStudioCallTryRequest({ model: "has space" }))).toEqual({ field: "model", status: 400 });
    expect(refusal(() => parseStudioCallTryRequest({ temperature: 3 }))).toEqual({ field: "temperature", status: 400 });
    expect(refusal(() => parseStudioCallTryRequest({ tools: [""] }))).toEqual({ field: "tools", status: 400 });
    expect(refusal(() => parseStudioCallTryRequest({ messages: [] }))).toEqual({ field: "messages", status: 400 });
    const many = Array.from({ length: STUDIO_CALL_TRY_MESSAGE_LIMIT + 1 }, () => ({ role: "user", content: "x" }));
    expect(refusal(() => parseStudioCallTryRequest({ messages: many }))).toEqual({ field: "messages", status: 400 });
    expect(refusal(() => parseStudioCallTryRequest({ messages: [{ role: "note", content: "2 earlier messages are not kept." }] })))
      .toEqual({ field: "messages[0].role", status: 400 });
    expect(refusal(() => parseStudioCallTryRequest({ messages: [{ role: "tool", content: "{}" }] }))).toEqual({ field: "messages[0].toolCallId", status: 400 });
  });

  it("is in the OpenAPI document, with the trace tree", () => {
    const doc = studioOpenApiDocument() as { paths: Record<string, Record<string, { operationId: string }>> };
    expect(doc.paths["/studio/v1/runs/{runId}/calls/{callId}/try"]?.post?.operationId).toBe("tryRunCall");
    expect(doc.paths["/studio/v1/runs/{runId}/calls/{callId}/try"]?.get?.operationId).toBe("getRunCallTry");
    expect(doc.paths["/studio/v1/runs/{runId}/trace-tree"]?.get?.operationId).toBe("getRunTraceTree");
    for (const name of [...Object.keys(STUDIO_CALL_TRY_COMPONENT_SCHEMAS), ...Object.keys(STUDIO_TRACE_TREE_COMPONENT_SCHEMAS)]) {
      expect(STUDIO_COMPONENT_SCHEMAS[name], name).toBeDefined();
    }
  });
});

describe("a try's starting point and the setting a try makes", () => {
  it("says what the turn ran with, and the setting it ran with, in the OpenAPI shape", () => {
    const start: StudioCallTryStart = {
      runId: "run_1", callId: "model_1", nodeId: "writer", model: "verify-alt-model", temperature: 0.9, tools: ["acme_docs"], allowedTools: ["acme_docs", "acme_numbers"],
      setting: { preset: { id: "preset_1", name: "Alt writer", version: 2 }, config: { nodes: { writer: { model: "verify-alt-model", temperature: 0.9 } } }, rebuilt: false }
    };
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryStart" }, start, document)).toEqual([]);
    const asWritten = { ...start, temperature: null, setting: { preset: null, config: {}, rebuilt: false } };
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryStart" }, asWritten, document)).toEqual([]);
  });

  it("keeps the setting the turn ran with and puts only what was tried on the tried node (S2-TRACE verdict 2)", () => {
    const ran = { context: { region: "EU" }, model: "top-model", nodes: { writer: { model: "verify-alt-model", temperature: 0.9 }, numbers: { temperature: 0.2 } } };
    expect(studioTriedSettingConfig(ran, "writer", { instructions: "Be brief." })).toEqual({
      context: { region: "EU" }, model: "top-model",
      nodes: { writer: { model: "verify-alt-model", temperature: 0.9, instructions: "Be brief." }, numbers: { temperature: 0.2 } }
    });
    expect(studioTriedSettingConfig({}, "writer", { instructions: "Be brief.", temperature: undefined } as unknown as Parameters<typeof studioTriedSettingConfig>[2])).toEqual({ nodes: { writer: { instructions: "Be brief." } } });
    // Another node of the same agent that sets a tried field takes the tried value (one agent, one value per field).
    const twice = { nodes: { draft: { temperature: 0.2, model: "m1" }, final: { temperature: 0.2 } } };
    expect(studioTriedSettingConfig(twice, "draft", { temperature: 0.7 }, ["draft", "final"]).nodes).toEqual({ draft: { temperature: 0.7, model: "m1" }, final: { temperature: 0.7 } });
    expect(ran.nodes.writer).toEqual({ model: "verify-alt-model", temperature: 0.9 });
  });
});

describe("a fork that names a setting", () => {
  it("takes a setting, or null for the entry as written, and refuses a malformed one", () => {
    expect(parseStudioForkRequest({ checkpointId: "cp", preset: { id: "preset_1" } }).preset).toEqual({ id: "preset_1" });
    expect(parseStudioForkRequest({ checkpointId: "cp", preset: null }).preset).toBeNull();
    expect(refusal(() => parseStudioForkRequest({ checkpointId: "cp", preset: { id: "p", extra: 1 } })).status).toBe(400);
    expect(refusal(() => parseStudioForkRequest({ checkpointId: "cp", preset: "p" })).status).toBe(400);
  });
});
