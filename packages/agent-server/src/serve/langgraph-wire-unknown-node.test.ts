// POST /threads/{id}/state naming an as_node the graph does not declare: Studio answers 422 invalid_request with
// error.details.refusal "unknown_state_node"; the LangGraph mount turns exactly that into a 400 with one fixed detail, as
// LangGraph Server answers 400 for an unknown node. The detail never holds the node name (langgraph-error-detail.test.ts rule).
// Pure translation table: always runs, no server.
import { describe, expect, it } from "vitest";
import * as translate from "./mounts/langgraph/translate.js";

const STATE = "/threads/{thread_id}/state";
const refusal = (value: unknown) => ({ error: { code: "invalid_request", message: "Invalid LangGraph state update, node or checkpoint", details: { threadId: "t-1", ...(value === undefined ? {} : { refusal: value }) } } });
type Hint = { status: number; reason: string } | undefined;
const hintOf = (method: string, pattern: string, status: number, value: unknown): Hint => {
  const operation = (translate as Record<string, unknown>).langgraphStateUpdateRefusal;
  expect(operation, "translate.ts must export langgraphStateUpdateRefusal").toBeTypeOf("function");
  return (operation as (...args: unknown[]) => Hint)(method, pattern, status, value);
};

describe("LG-UNKNOWN-NODE-STATUS: an undeclared as_node on update_state", () => {
  it("answers 400 with the fixed detail for a 422 carrying details.refusal unknown_state_node on POST state", () => {
    const hint = hintOf("POST", STATE, 422, refusal("unknown_state_node"));
    expect(hint).toEqual({ status: 400, reason: "Node does not exist" });
    expect(translate.langgraphErrorDetail(400, "Bad Request", { reason: hint!.reason })).toBe("Node does not exist");
  });

  it("leaves a 422 without the refusal at 422", () => {
    expect(hintOf("POST", STATE, 422, refusal(undefined))).toBeUndefined();
    expect(hintOf("POST", STATE, 422, refusal("something_else"))).toBeUndefined();
    expect(hintOf("POST", STATE, 422, { error: { code: "invalid_request", details: {} } })).toBeUndefined();
    expect(hintOf("POST", STATE, 422, undefined)).toBeUndefined();
    expect(hintOf("POST", STATE, 422, "unknown_state_node")).toBeUndefined();
  });

  it("leaves a message that says the node does not exist, without the refusal, at 422", () => {
    const value = { error: { code: "invalid_request", message: "Node nope does not exist", details: { threadId: "t-1" } } };
    expect(hintOf("POST", STATE, 422, value)).toBeUndefined();
    expect(hintOf("POST", STATE, 422, { error: { code: "invalid_request", message: "unknown_state_node" } })).toBeUndefined();
  });

  it("reads the refusal as an own, exactly equal value", () => {
    const inherited = Object.create({ refusal: "unknown_state_node" }) as object;
    expect(hintOf("POST", STATE, 422, { error: { code: "invalid_request", details: inherited } })).toBeUndefined();
    expect(hintOf("POST", STATE, 422, refusal("Unknown_State_Node"))).toBeUndefined();
    expect(hintOf("POST", STATE, 422, refusal(["unknown_state_node"]))).toBeUndefined();
  });

  it("changes no other status, route or method", () => {
    const value = refusal("unknown_state_node");
    for (const status of [200, 400, 404, 409, 502]) expect(hintOf("POST", STATE, status, value), String(status)).toBeUndefined();
    for (const [method, pattern] of [["GET", STATE], ["PATCH", STATE], ["POST", "/threads/{thread_id}/runs"], ["POST", "/threads/{thread_id}/runs/stream"],
      ["POST", "/threads/{thread_id}/history"], ["POST", "/threads/{thread_id}/copy"], ["POST", "/runs"], ["POST", "/threads/{thread_id}/state/checkpoint"]]) {
      expect(hintOf(method!, pattern!, 422, value), `${method} ${pattern}`).toBeUndefined();
    }
  });

  it("holds no request value in the detail", () => {
    const value = { error: { code: "invalid_request", message: "synthetic-node-name", details: { threadId: "synthetic-thread", refusal: "unknown_state_node", node: "synthetic-node-name" } } };
    const hint = hintOf("POST", STATE, 422, value);
    expect(hint?.reason).toBe("Node does not exist");
    expect(JSON.stringify(hint)).not.toMatch(/synthetic/);
  });
});
