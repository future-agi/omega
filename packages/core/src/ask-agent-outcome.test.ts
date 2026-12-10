// askOutcome (ask-agent-outcome.ts): what one ask_agent or ask_agent_result call came to, read from the result's own
// structured fields (status, code, agent, asks, open, runId) and never from its message text. Hand-built results; the
// agents are invented. The fields themselves, as the ask tools set them, are ask-agent-result-fields.test.ts.
import { describe, expect, it } from "vitest";
import { ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, type JsonObject } from "./index.js";
import * as root from "./index.js";
import { askOutcome } from "./ask-agent-outcome.js";

const PAYROLL = { id: "payroll", name: "Payroll" };
const TRAVEL = { id: "travel-desk", name: "Travel Desk" };
const result = (status: string, extra: JsonObject = {}, agent: JsonObject = TRAVEL): JsonObject =>
  ({ askId: "ask_0001", status, agent, ...extra });
const blank = { status: "done", code: null, agentId: null, agentName: null, sent: null, limit: null, runId: null, open: false };

describe("askOutcome: one per status and code", () => {
  it("done: answered, with the asked agent's run and the count", () => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("done", { answer: "An aisle seat.", runId: "run_travel_1", traceId: "trace_t", asks: { sent: 1, limit: 2 } }))).toEqual({
      status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_travel_1", open: false
    });
  });

  it("refused by the target's settings: refused, no run", () => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("refused", { code: "ask_refused_by_target", message: "Payroll's settings refused this ask." }, PAYROLL))).toEqual({
      ...blank, status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll"
    });
  });

  it.each(["ask_unknown_agent", "ask_ambiguous_agent", "ask_self", "ask_invalid_request"])("a target-side refusal (%s) is refused", (code) => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("refused", { code }, PAYROLL))?.status).toBe("refused");
  });

  it("an unknown handle is refused, and its empty agent names nobody", () => {
    expect(askOutcome(ASK_AGENT_RESULT_TOOL_NAME, result("refused", { code: "ask_unknown_handle" }, { id: "", name: "" }))).toEqual({
      ...blank, status: "refused", code: "ask_unknown_handle"
    });
  });

  it("the ask limit: not sent, with the count from the result's own fields", () => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("refused", { code: "ask_run_limit", asks: { sent: 2, limit: 2 }, message: "Detail: asks sent for this request: 9 of 9." }))).toEqual({
      ...blank, status: "not_sent", code: "ask_run_limit", agentId: "travel-desk", agentName: "Travel Desk", sent: 2, limit: 2
    });
  });

  it.each(["ask_depth_limit", "ask_concurrency_limit"])("%s: not sent", (code) => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("refused", { code }))?.status).toBe("not_sent");
  });

  it("timed out while waiting: timed_out and open for collect", () => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("timed_out", { code: "ask_timeout", open: true, asks: { sent: 1, limit: 2 } }))).toEqual({
      ...blank, status: "timed_out", code: "ask_timeout", agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, open: true
    });
  });

  it("stopped at the run limit: timed_out and not open, whatever the message says", () => {
    const stopped = askOutcome(ASK_AGENT_RESULT_TOOL_NAME, result("timed_out", { code: "ask_timeout", message: "The ask stayed open for Trip Planner to collect." }));
    expect(stopped).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false });
  });

  it("failed: failed, with its code and the run when the asked agent ran", () => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("failed", { code: "ask_target_failed", runId: "run_travel_2" }))).toEqual({
      ...blank, status: "failed", code: "ask_target_failed", agentId: "travel-desk", agentName: "Travel Desk", runId: "run_travel_2"
    });
  });

  it("a handle (running): open", () => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("running", { asks: { sent: 1, limit: 3 } }))).toEqual({
      ...blank, status: "open", agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 3, open: true
    });
  });

  it("a collected answer reads the same as an answer", () => {
    expect(askOutcome(ASK_AGENT_RESULT_TOOL_NAME, result("done", { runId: "run_travel_3" }))).toMatchObject({ status: "done", runId: "run_travel_3" });
  });
});

describe("askOutcome: anything else is not an ask outcome", () => {
  it("another tool's result, even one shaped like an ask", () => {
    expect(askOutcome("lookup_order", result("refused", { code: "ask_refused_by_target" }))).toBeUndefined();
  });

  it.each([
    ["null", null], ["a string", "refused"], ["an array", [result("done")]], ["no status", { askId: "ask_1", agent: TRAVEL }],
    ["an unknown status", result("maybe")], ["a status that is not a string", { ...result("done"), status: 1 }],
    ["a truncated result", { studioTruncated: true, preview: "{\"askId\"", characters: 20_000 }]
  ])("malformed input: %s", (_name, value) => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, value)).toBeUndefined();
  });

  it("reads own fields only: an inherited status, code or count is not the result's", () => {
    const polluted = Object.assign(Object.create({ status: "done", code: "ask_run_limit", asks: { sent: 1, limit: 1 } }), { askId: "ask_1", agent: TRAVEL });
    expect(askOutcome(ASK_AGENT_TOOL_NAME, polluted)).toBeUndefined();
    const inheritedCode = Object.assign(Object.create({ code: "ask_run_limit", open: true, runId: "run_x" }), { askId: "ask_1", status: "timed_out", agent: TRAVEL });
    expect(askOutcome(ASK_AGENT_TOOL_NAME, inheritedCode)).toEqual({ ...blank, status: "timed_out", agentId: "travel-desk", agentName: "Travel Desk" });
  });

  it("counts that are not numbers are left out", () => {
    expect(askOutcome(ASK_AGENT_TOOL_NAME, result("refused", { code: "ask_run_limit", asks: { sent: "2", limit: null } }))).toMatchObject({ sent: null, limit: null });
  });

  it("an agent id or name cut at 200 characters keeps no lone half of a character made of two UTF-16 units", () => {
    const emoji = "\u{1F600}";
    const id = `${"I".repeat(199)}${emoji}tail`;
    const name = `${"N".repeat(198)}${emoji}${emoji}`;
    const outcome = askOutcome(ASK_AGENT_TOOL_NAME, result("refused", { code: "ask_unknown_agent" }, { id, name }));
    expect(outcome).toMatchObject({ agentId: "I".repeat(199), agentName: `${"N".repeat(198)}${emoji}` });
  });

  it("is exported from the package root", () => {
    expect(root.askOutcome).toBe(askOutcome);
  });
});
