import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./openapi.js";

describe("deployment stop OpenAPI contract", () => {
  it("documents the 409 conflict response for stopDeployment with StudioErrorBody", () => {
    const document = studioOpenApiDocument() as {
      paths: Record<string, Record<string, {
        responses: Record<string, {
          description: string;
          content?: { "application/json"?: { schema?: unknown } };
        }>;
      }>>;
    };
    const stop409 = document.paths["/studio/v1/deployment/stop"]?.post?.responses["409"];
    const resume409 = document.paths["/studio/v1/deployment/resume"]?.post?.responses["409"];
    expect(stop409).toBeDefined();
    expect(stop409?.content).toEqual(resume409?.content);
    expect(stop409?.content?.["application/json"]?.schema).toEqual({ $ref: "#/components/schemas/StudioErrorBody" });
    expect(stop409?.description).toContain("runtimes kept writing");
  });
});
