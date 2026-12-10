// A run's `reasoningEffort` on the run and chat request bodies: low, medium or high is kept as given, absence sends
// nothing, and anything else is refused as invalid_run naming the field. The OpenAPI document declares the same.

import { describe, expect, it } from "vitest";
import { parseStudioChatEditRequest, parseStudioChatRetryRequest, parseStudioChatSendRequest } from "./chat.js";
import { StudioProtocolError } from "./errors.js";
import { parseStudioEntryRunRequest } from "./thread.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";

const VALID = ["low", "medium", "high"] as const;
const INVALID: readonly unknown[] = ["max", "minimal", "", "HIGH", " high", 1, null, {}, ["low"]];

/** What a parser does with a body: its answer, or the refusal's code, status, message and details. */
function parsed(parse: () => unknown): unknown {
  try { return { ok: parse() }; } catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    return { refused: { code: error.code, status: error.status, message: error.message, details: error.details } };
  }
}

const refusal = { refused: { code: "invalid_run", status: 400, message: "reasoningEffort must be low, medium or high", details: { field: "reasoningEffort" } } };

describe("run request reasoningEffort", () => {
  it("a run request keeps low, medium or high and sends nothing when absent", () => {
    for (const reasoningEffort of VALID) {
      expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", reasoningEffort }))).toEqual({ ok: { input: "hello", reasoningEffort } });
    }
    expect(parsed(() => parseStudioEntryRunRequest({ input: "hello" }))).toEqual({ ok: { input: "hello" } });
  });

  it("a run request refuses any other effort as invalid_run on the field", () => {
    for (const reasoningEffort of INVALID) {
      expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", reasoningEffort })), JSON.stringify(reasoningEffort)).toEqual(refusal);
    }
  });

  it("chat send, edit and retry take it the same way", () => {
    for (const reasoningEffort of VALID) {
      expect(parsed(() => parseStudioChatSendRequest({ message: "hi", reasoningEffort }))).toEqual({ ok: { message: "hi", reasoningEffort } });
      expect(parsed(() => parseStudioChatEditRequest({ message: "hi", reasoningEffort }))).toEqual({ ok: { message: "hi", reasoningEffort } });
      expect(parsed(() => parseStudioChatRetryRequest({ reasoningEffort }))).toEqual({ ok: { reasoningEffort } });
    }
    expect(parsed(() => parseStudioChatSendRequest({ message: "hi" }))).toEqual({ ok: { message: "hi" } });
    for (const reasoningEffort of INVALID) {
      expect(parsed(() => parseStudioChatSendRequest({ message: "hi", reasoningEffort }))).toEqual(refusal);
      expect(parsed(() => parseStudioChatEditRequest({ message: "hi", reasoningEffort }))).toEqual(refusal);
      expect(parsed(() => parseStudioChatRetryRequest({ reasoningEffort }))).toEqual(refusal);
    }
  });

  it("the OpenAPI document declares it on the run and chat request bodies", () => {
    const document = studioOpenApiDocument();
    for (const schema of ["StudioEntryRunRequest", "StudioChatSendRequest", "StudioChatEditRequest", "StudioChatRetryRequest"]) {
      const base = schema === "StudioEntryRunRequest" ? { input: "hello" } : schema === "StudioChatRetryRequest" ? {} : { message: "hi" };
      const component = { $ref: `#/components/schemas/${schema}` };
      for (const reasoningEffort of VALID) {
        expect(validateStudioJsonSchema(component, { ...base, reasoningEffort }, document), `${schema} ${reasoningEffort}`).toEqual([]);
      }
      for (const reasoningEffort of ["max", "", 1]) {
        expect(validateStudioJsonSchema(component, { ...base, reasoningEffort }, document).length, `${schema} ${String(reasoningEffort)}`).toBeGreaterThan(0);
      }
    }
  });
});
