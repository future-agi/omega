// @vitest-environment node
// Route B's effective refusal policy, not the sealed historical r6 fixture.
// All values are synthetic; these checks make no provider or network request.
import { describe, expect, it } from "vitest";
import {
  ONE_KEY_REFUSAL_CODES as CORE_REFUSAL_CODES,
  OneKeyGatewayOutcomeUnknownError,
  isOneKeyFailoverForbidden,
  readOneKeyGatewayEvidence,
  type AgentWorkflowStreamEvent,
  type OneKeyGatewayEvidence
} from "@omega/core";
import { readStudioGatewayEvidence } from "../calls/gateway-evidence.js";
import { CORE_ONE_KEY_ROUTE_AVAILABLE, ONE_KEY_REFUSAL_CODES, oneKeyRefusal } from "./one-key.js";

const TIMEOUT = "The gateway timed out. Check whether the request was applied before sending it again. Only if it is safe to resend, try again later with an appropriate deadline.";
const body = (code: string) => ({ error: { code } });

describe("Studio's Route B Core boundary", () => {
  it.each([undefined, null, "17", "0", "not-seconds"])("does not add a timed resend instruction to a terminal gateway timeout (%s)", (retryAfter) => {
    expect(CORE_REFUSAL_CODES.gateway_timeout).toEqual({ status: 504, retry: "no-retry" });
    expect(oneKeyRefusal(504, body("gateway_timeout"), retryAfter)).toEqual({ says: TIMEOUT, kept: true });
  });

  it("keeps the historical mirror sealed without using its obsolete timeout policy", () => {
    expect(ONE_KEY_REFUSAL_CODES.gateway_timeout).toEqual({ status: 504, retry: "backoff" });
    expect(Object.isFrozen(ONE_KEY_REFUSAL_CODES.gateway_timeout)).toBe(true);
    expect(CORE_ONE_KEY_ROUTE_AVAILABLE).toBe(true);
  });

  it("still offers a delay for an admitted retryable pair, but not a mismatched status", () => {
    expect(oneKeyRefusal(429, body("rate_limit_exceeded"), "17").says).toContain("try again after 17 seconds");
    expect(oneKeyRefusal(503, body("gateway_timeout"), "17")).toEqual({ says: "The gateway refused this request.", kept: true });
  });

  it("reads the actual Core unknown-outcome error without inventing a request identity", () => {
    const error = new OneKeyGatewayOutcomeUnknownError();
    expect(isOneKeyFailoverForbidden(error)).toBe(true);
    expect(readStudioGatewayEvidence(error)).toMatchObject({
      phase: "final", evidence: { dispatched: "unknown", gatewayRequestId: null, clientRequestId: null }
    });
  });

  it("accepts Core's typed step metadata after Core, not Studio, reads the headers", () => {
    const gatewayEvidence: OneKeyGatewayEvidence = readOneKeyGatewayEvidence(new Headers({
      "x-agentcc-dispatched": "false",
      "x-agentcc-request-id": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "x-agentcc-client-request-id": "synthetic-client"
    }));
    const event = {
      kind: "workflow.step.failed", timestamp: "2026-01-01T00:00:00.000Z",
      workflowId: "synthetic-workflow", workflowRunId: "synthetic-run", traceId: "synthetic-trace",
      nodeId: "synthetic-node", metadata: { gatewayEvidence }
    } satisfies AgentWorkflowStreamEvent;
    expect(readStudioGatewayEvidence(event)).toMatchObject({ phase: "final", evidence: {
      dispatched: false, gatewayRequestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", clientRequestId: "synthetic-client"
    } });
  });
});
