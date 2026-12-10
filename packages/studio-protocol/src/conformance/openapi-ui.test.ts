import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./openapi.js";

type Op = Record<string, any>;
const pathsOf = (document: Record<string, unknown>) => document.paths as Record<string, Record<string, Op>>;

describe("generative UI operations in the OpenAPI document", () => {
  for (const [label, document] of [
    ["dev", studioOpenApiDocument()],
    ["serve", studioOpenApiDocument({ mode: "serve", deployment: { name: "support-bot", revision: 7 } })]
  ] as const) {
    it(`${label}: GET /studio/v1/entries/{entryId}/ui is listEntryUi, tagged Entries, with 200/401/403/404`, () => {
      const op = pathsOf(document)["/studio/v1/entries/{entryId}/ui"]?.get;
      expect(op?.operationId).toBe("listEntryUi");
      expect(op?.tags).toEqual(["Entries"]);
      expect(Object.keys(op?.responses ?? {})).toEqual(expect.arrayContaining(["200", "401", "403", "404"]));
      expect(JSON.stringify(op?.responses["200"])).toContain("StudioEntryUi");
    });
    it(`${label}: GET /studio/v1/entries/{entryId}/ui/{file} is getEntryUiFile, serving js and css with immutable caching`, () => {
      const op = pathsOf(document)["/studio/v1/entries/{entryId}/ui/{file}"]?.get;
      expect(op?.operationId).toBe("getEntryUiFile");
      expect((op?.parameters ?? []).map((p: Op) => p.name)).toEqual(expect.arrayContaining(["entryId", "file"]));
      const content = Object.keys(op?.responses["200"]?.content ?? {});
      expect(content).toEqual(expect.arrayContaining(["text/javascript", "text/css"]));
      expect(JSON.stringify(op?.responses["200"])).toMatch(/immutable/);
      expect(Object.keys(op?.responses ?? {})).toEqual(expect.arrayContaining(["401", "403", "404"]));
    });
  }
  it("voice conventions: the new operations never say omega dev in serve, and keep the standard 403 text", () => {
    const serve = studioOpenApiDocument({ mode: "serve", deployment: { name: "support-bot", revision: 7 } });
    const ops = ["/studio/v1/entries/{entryId}/ui", "/studio/v1/entries/{entryId}/ui/{file}"].map((path) => pathsOf(serve)[path]?.get);
    expect(ops.every((op) => op !== undefined)).toBe(true);
    for (const op of ops) {
      expect(JSON.stringify(op)).not.toMatch(/omega dev/i);
      expect(op!.responses["403"].description).toBe("The request's Origin is not this server or an allowed origin.");
      expect(op!["x-omega-serve-operator-only"]).toBeUndefined();
      expect(op!["x-omega-serve-refused"]).toBeUndefined();
    }
  });
});
