// A run's `afterSeconds` is an integer >= 0, as LangGraph Platform's `after_seconds`.
// 0 means no delay. A non-integer, a negative or a non-number is refused with 400 invalid_run naming `afterSeconds`.
// There is no one-day cap; the only ceiling is STUDIO_MAX_AFTER_SECONDS, far above a day, which keeps a delayed
// start a valid date with a four-digit year (see its comment).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STUDIO_RUN_COMPONENT_SCHEMAS } from "./conformance/components-runs.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { StudioProtocolError } from "./errors.js";
import { parseStudioRerunRequest, parseStudioRunPolicy, STUDIO_MAX_AFTER_SECONDS } from "./stream-modes.js";
import { parseStudioEntryRunRequest } from "./thread.js";

const DAY = 86_400, WEEK = 7 * DAY;
const refused = [1.5, 0.5, -1, -0.5, "5", "", NaN, Infinity, -Infinity, null, true, [5], { seconds: 5 }] as const;
const accepted = [0, 1, 60, DAY, DAY + 1, WEEK, 365 * DAY] as const;

const parsers = [
  ["policy", (afterSeconds: unknown) => parseStudioRunPolicy({ afterSeconds })],
  ["entry run", (afterSeconds: unknown) => parseStudioEntryRunRequest({ input: "hello", afterSeconds })],
  ["rerun", (afterSeconds: unknown) => parseStudioRerunRequest({ afterSeconds })]
] as const;

function refusal(run: () => unknown): StudioProtocolError {
  try { run(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("afterSeconds is an integer >= 0", () => {
  it.each(parsers)("%s refuses non-integers, negatives and non-numbers with 400 invalid_run naming afterSeconds", (_name, parse) => {
    for (const value of refused) {
      const error = refusal(() => parse(value));
      expect([String(value), error.code, error.status, error.details]).toEqual([String(value), "invalid_run", 400, { field: "afterSeconds" }]);
      expect(error.message).toMatch(/afterSeconds/);
      expect(error.message).toMatch(/integer/);
    }
  });

  it.each(parsers)("%s accepts 0 and whole seconds well past a day (no 86400 cap)", (_name, parse) => {
    for (const value of accepted) expect(parse(value)).toMatchObject({ afterSeconds: value });
  });

  it("the only ceiling is far above a day and keeps the delayed start a valid four-digit-year date", () => {
    expect(Number.isSafeInteger(STUDIO_MAX_AFTER_SECONDS)).toBe(true);
    expect(STUDIO_MAX_AFTER_SECONDS).toBeGreaterThanOrEqual(365 * DAY);
    expect(parseStudioRunPolicy({ afterSeconds: STUDIO_MAX_AFTER_SECONDS })).toEqual({ afterSeconds: STUDIO_MAX_AFTER_SECONDS });
    expect(new Date(Date.now() + STUDIO_MAX_AFTER_SECONDS * 1000).toISOString()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    for (const value of [STUDIO_MAX_AFTER_SECONDS + 1, Number.MAX_SAFE_INTEGER, 1e300]) {
      const error = refusal(() => parseStudioRunPolicy({ afterSeconds: value }));
      expect([value, error.code, error.status, error.details]).toEqual([value, "invalid_run", 400, { field: "afterSeconds" }]);
    }
  });

  it("OpenAPI declares afterSeconds an integer >= 0 in the entry run (stateless, thread and batch runs), rerun and policy view schemas, as served", () => {
    const declared = { type: "integer", minimum: 0, maximum: STUDIO_MAX_AFTER_SECONDS };
    const document = studioOpenApiDocument();
    const schemas = (document as { components: { schemas: Record<string, { properties: Record<string, unknown> }> } }).components.schemas;
    for (const name of ["StudioEntryRunRequest", "StudioRerunRequest"]) {
      expect([name, STUDIO_RUN_COMPONENT_SCHEMAS[name]!.properties!.afterSeconds]).toEqual([name, declared]);
      expect([name, schemas[name]!.properties.afterSeconds]).toEqual([name, declared]);
    }
    expect(STUDIO_RUN_COMPONENT_SCHEMAS.StudioRunPolicyView!.properties!.afterSeconds).toEqual({ anyOf: [declared, { type: "null" }] });
    const runRequest = STUDIO_RUN_COMPONENT_SCHEMAS.StudioEntryRunRequest!;
    for (const value of accepted) expect(validateStudioJsonSchema(runRequest, { input: "x", afterSeconds: value }, document), String(value)).toEqual([]);
    for (const value of [1.5, -1, "5", STUDIO_MAX_AFTER_SECONDS + 1]) {
      expect(validateStudioJsonSchema(runRequest, { input: "x", afterSeconds: value }, document), String(value)).not.toEqual([]);
    }
    const committed = readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8");
    expect(committed).not.toMatch(/"afterSeconds": \{\s*"type": "number"/);
    expect(JSON.parse(committed)).toEqual(studioOpenApiDocument());
  });
});
