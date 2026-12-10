import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./openapi.js";

describe("thread delete erase", () => {
  it("deleteThread documents eraseTranscript and the transcriptsErased count", () => {
    const document = studioOpenApiDocument() as unknown as {
      paths: Record<string, { delete: { parameters: unknown[] } }>;
      components: { schemas: Record<string, { properties: Record<string, unknown>; required: string[] }> };
    };
    expect(document.paths["/studio/v1/threads/{threadId}"]!.delete.parameters).toContainEqual(
      expect.objectContaining({ name: "eraseTranscript", in: "query", schema: { enum: ["true"] } }));
    const deleted = document.components.schemas.StudioThreadDeleted!;
    expect(deleted.properties.transcriptsErased).toEqual({ type: "integer", minimum: 0 });
    expect(deleted.required).not.toContain("transcriptsErased");
    expect(readFileSync(new URL("../../openapi/studio-v1.openapi.json", import.meta.url), "utf8")).toContain('"eraseTranscript"');
  });
});
