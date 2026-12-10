// The seed route reads its body with Studio's request body limit (thread-seed.ts readBody over state.maxBodyBytes), as every other
// Studio route does. The OpenAPI 413 text and the LangGraph deploy doc must name that option, not a seed-specific cap.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { STUDIO_DEFAULT_MAX_BODY_BYTES } from "./index.js";

describe("seed body limit wording", () => {
  it("STUDIO-SEED-DOC-LIMIT-MATCHES-CODE: the OpenAPI 413 and the deploy doc name maxRequestBodyBytes and its default, not a 64 MiB seed cap", () => {
    const document = studioOpenApiDocument() as unknown as { paths: Record<string, Record<string, { operationId?: string; responses: Record<string, { description: string }> }>> };
    const seed = document.paths["/studio/v1/threads/{threadId}/seed"]!["post"]!;
    expect(seed.operationId).toBe("seedThread");
    const description = seed.responses["413"]!.description;
    expect(description).toContain("maxRequestBodyBytes");
    expect(description).toContain(String(STUDIO_DEFAULT_MAX_BODY_BYTES));
    expect(description).not.toContain("64 MiB");

    const doc = readFileSync(new URL("../../../docs/public-docs/deploy/frameworks/langgraph.md", import.meta.url), "utf8");
    const line = doc.split("\n").find((entry) => entry.startsWith("- The seed body"));
    expect(line, "the seed body bullet").toBeDefined();
    expect(line).toContain("maxRequestBodyBytes");
    expect(line).toContain(String(STUDIO_DEFAULT_MAX_BODY_BYTES));
    expect(line).not.toContain("64 MiB");
  });
});
