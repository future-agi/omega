import { describe, expect, it } from "vitest";
import { checkResponse } from "./shape-suite.js";
import { STUDIO_DEV_OPERATIONS } from "./openapi-dev.js";
import { studioOpenApiDocument } from "./openapi.js";
import type { StudioJsonSchema } from "./json-schema.js";
const document = studioOpenApiDocument() as StudioJsonSchema;
const snapshot = (url: string) => JSON.stringify({ attempt: 1, version: 2, state: "succeeded", logs: [], url, target: "self-hosted" });
describe("deployment schemas", () => {
  it("accepts HTTPS proxy URLs and the explicit token reply in the operation contract", () => {
    expect(checkResponse(document, "get", "/studio/v1/deploy", 200, "application/json", snapshot("https://agent.example/proxy/app")).ok).toBe(true);
    expect(checkResponse(document, "get", "/studio/v1/deploy/token?attempt=1&attemptId=synthetic-attempt", 200, "application/json", JSON.stringify({ token: "synthetic-access" })).ok).toBe(true);
  });
  it.each(["https://user@agent.example", "https://agent.example/?secret=x", "https://agent.example/#secret", "http://remote.example", "https://agent.example/\\x", "https://agent.example/ x"])("rejects unsafe contract URL %s", (url) => {
    expect(checkResponse(document, "get", "/studio/v1/deploy", 200, "application/json", snapshot(url)).ok).toBe(false);
  });
});

it("documents opaque attempt identity and accepts legacy snapshots without enabling token fallback", () => {
  const value = JSON.parse(snapshot("https://agent.example/proxy"));
  expect(checkResponse(document, "get", "/studio/v1/deploy", 200, "application/json", JSON.stringify(value)).ok).toBe(true);
  expect(checkResponse(document, "get", "/studio/v1/deploy", 200, "application/json", JSON.stringify({ ...value, attemptId: "synthetic-attempt" })).ok).toBe(true);
  expect(checkResponse(document, "get", "/studio/v1/deploy", 200, "application/json", JSON.stringify({ ...value, attemptId: "" })).ok).toBe(false);
  expect(STUDIO_DEV_OPERATIONS.find((operation) => operation.operationId === "getDeployToken")?.parameters)
    .toEqual(expect.arrayContaining([expect.objectContaining({ name: "attemptId", in: "query", schema: { type: "string", minLength: 1 } })]));
});
