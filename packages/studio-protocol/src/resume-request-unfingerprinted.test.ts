// A Studio resume request may carry `allowUnfingerprintedCheckpoint`: true or false, nothing else, and a refusal never
// echoes the value it was given. The schema and the generated OpenAPI declare it as an optional boolean.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { parseStudioResumeRequest } from "./run.js";
import { STUDIO_RUN_COMPONENT_SCHEMAS } from "./conformance/components-runs.js";

const FIELD = "allowUnfingerprintedCheckpoint";

function refusal(run: () => unknown): StudioProtocolError {
  try { run(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a StudioProtocolError");
}

describe("resume request allowUnfingerprintedCheckpoint", () => {
  it("parseStudioResumeRequest accepts allowUnfingerprintedCheckpoint true or false and rejects other values without echoing them", () => {
    for (const value of [true, false]) {
      expect(() => parseStudioResumeRequest({ checkpointId: "c", [FIELD]: value })).not.toThrow();
    }
    expect(() => parseStudioResumeRequest({ checkpointId: "c" })).not.toThrow();
    for (const value of ["SENTINEL-7", 1, null]) {
      const error = refusal(() => parseStudioResumeRequest({ checkpointId: "c", [FIELD]: value }));
      expect(error.status).toBe(400);
      expect(error.code).toBe("invalid_run");
      expect(error.message).toBe("resume request allowUnfingerprintedCheckpoint must be true or false");
      expect(error.details?.field).toBe(FIELD);
      expect(error.message).not.toContain("SENTINEL-7");
      expect(JSON.stringify(error.details)).not.toContain("SENTINEL-7");
    }
  });

  it("the StudioResumeRequest schema and the generated OpenAPI declare allowUnfingerprintedCheckpoint as an optional boolean", () => {
    const component = STUDIO_RUN_COMPONENT_SCHEMAS.StudioResumeRequest as { properties: Record<string, { type?: string }>; required?: string[] };
    expect(component.properties[FIELD]?.type).toBe("boolean");
    expect(component.required ?? []).not.toContain(FIELD);

    const document = JSON.parse(readFileSync(new URL("../openapi/studio-v1.openapi.json", import.meta.url), "utf8")) as {
      components: { schemas: Record<string, { properties: Record<string, { type?: string }>; required?: string[] }> };
    };
    const published = document.components.schemas.StudioResumeRequest!;
    expect(published.properties[FIELD]?.type).toBe("boolean");
    expect(published.required ?? []).not.toContain(FIELD);
  });
});
