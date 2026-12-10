import { STUDIO_OPERATIONS, studioOpenApiDocument } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { decideServeRequest, serveActionOf, serveRefusalOf, type ServeAuthRequest } from "./actions.js";

describe("serve gives Studio deployment operations to the operator only", () => {
  it.each(["getDeploy", "startDeploy", "getDeployToken"])("classifies %s as operator-only: refused for an app user even with allow-all custom auth, offered to the operator", async (operationId) => {
    expect(STUDIO_OPERATIONS.some((operation) => operation.operationId === operationId)).toBe(true);
    const action = serveActionOf(operationId);
    expect(action).toBeDefined();
    expect(serveRefusalOf(operationId)).toBeUndefined();
    const request: ServeAuthRequest = {
      ...action!, operationId, method: operationId === "startDeploy" ? "POST" : "GET",
      pathname: "/studio/v1/deploy", principal: { kind: "user", id: "alice" }
    };
    const allow = () => ({ allow: true }) as const;
    expect(await decideServeRequest({ "*": allow }, request)).toEqual({
      allow: false, status: 403, reason: "Only the deployment's operator can do this; app users cannot."
    });
    expect(await decideServeRequest({ "*": allow }, { ...request, principal: { kind: "token" } })).toEqual({ allow: true });
    const paths = studioOpenApiDocument({ mode: "serve" }).paths as Record<string, Record<string, Record<string, unknown>>>;
    const declarations = Object.values(paths).flatMap(Object.values).filter((operation) => operation.operationId === operationId);
    expect(declarations).toHaveLength(1);
    expect(declarations[0]!["x-omega-serve-operator-only"]).toBe(true);
    expect(declarations[0]!["x-omega-serve-refused"]).toBeUndefined();
  });
});
