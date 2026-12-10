import { describe, expect, it, vi } from "vitest";
import { STUDIO_OPERATIONS } from "@omega/studio-protocol";
import { decideServeRequest, serveActionOf, serveRefusalOf, type ServeAuthHandlers, type ServeAuthRequest } from "./auth/actions.js";

const operations = [
  ["createEvaluator", "POST", "/studio/v1/evaluators", "create"],
  ["listEvaluators", "GET", "/studio/v1/evaluators", "search"],
  ["getEvaluator", "GET", "/studio/v1/evaluators/answer-check", "read"],
  ["getEvaluatorVersion", "GET", "/studio/v1/evaluators/answer-check/versions/1", "read"],
  ["deleteEvaluator", "DELETE", "/studio/v1/evaluators/answer-check", "delete"]
] as const;

describe("serve evaluator authorization", () => {
  it.each(operations)("classifies %s under evaluators with its declared operation", (operationId, method, _pathname, action) => {
    expect(serveActionOf(operationId)).toEqual({ resource: "evaluators", action });
    expect(serveRefusalOf(operationId)).toBeUndefined();
    expect(STUDIO_OPERATIONS.find((operation) => operation.operationId === operationId)?.method).toBe(method.toLowerCase());
  });

  it.each(operations)("a denying handler refuses %s with 403 before the forwarding callback", async (operationId, method, pathname, action) => {
    const classification = serveActionOf(operationId);
    expect(classification).toEqual({ resource: "evaluators", action });
    if (classification === undefined) throw new Error(`Unclassified operation: ${operationId}`);
    const request: ServeAuthRequest = { ...classification, operationId, method, pathname, principal: { kind: "token" } };
    const deny = vi.fn(() => ({ allow: false as const, status: 403 as const, reason: "Evaluator access is denied." }));
    const forward = vi.fn(async () => ({ status: 200 }));
    const handlers: ServeAuthHandlers = { [classification.resource]: deny };
    const decision = await decideServeRequest(handlers, request);
    const response = decision.allow ? await forward() : { status: decision.status };
    expect(deny).toHaveBeenCalledTimes(1);
    expect(deny).toHaveBeenCalledWith(request);
    expect(decision).toEqual({ allow: false, status: 403, reason: "Evaluator access is denied." });
    expect(response.status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
    // The action-specific decision overrides a resource-wide allow, without making evaluators dev-only.
    const specific: ServeAuthHandlers = { [classification.resource]: () => ({ allow: true }), [`evaluators:${action}`]: deny };
    expect(await decideServeRequest(specific, request)).toMatchObject({ allow: false, status: 403 });
    expect(await decideServeRequest({}, request)).toEqual({ allow: true });
  });
});
