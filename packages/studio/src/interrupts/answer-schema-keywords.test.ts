// A wait whose answerSchema uses a common keyword (oneOf, pydantic's $defs/$ref/anyOf) can be answered: the decision
// check runs the protocol's validator instead of refusing every answer with a 422.
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { answerProblems, checkDecision } from "./decision.js";

const wait = (answerSchema: Record<string, unknown>) => ({ kind: "wait" as const, key: "ask", nodeId: "ask", label: null, tool: null, answerSchema });
const answer = (value: unknown) => ({ decision: "answer" as const, answer: value as never });
function status(run: () => void): number | undefined {
  try { run(); return undefined; } catch (error) { if (error instanceof StudioProtocolError) return error.status; throw error; }
}

describe("answering a wait with a common answer schema", () => {
  it("a wait whose answerSchema uses oneOf accepts a matching answer (no 422)", () => {
    const row = wait({ oneOf: [{ type: "string", minLength: 1 }, { type: "object", properties: { n: { type: "integer" } }, required: ["n"] }] });
    expect(status(() => checkDecision(row, answer("yes"), undefined))).toBeUndefined();
    expect(status(() => checkDecision(row, answer({ n: 2 }), undefined))).toBeUndefined();
    expect(status(() => checkDecision(row, answer(true), undefined))).toBe(422);
  });

  it("a wait with a pydantic-style schema ($defs, $ref, anyOf, format, exclusiveMinimum) checks the answer", () => {
    const schema = {
      title: "Review", type: "object", required: ["decision"],
      $defs: { Decision: { enum: ["approve", "edit"], title: "Decision", type: "string" } },
      properties: {
        decision: { $ref: "#/$defs/Decision" },
        note: { anyOf: [{ type: "string", format: "email" }, { type: "null" }], default: null, title: "Note" },
        amount: { type: "number", exclusiveMinimum: 0, title: "Amount" }
      }
    };
    expect(answerProblems(schema, { decision: "approve", note: null, amount: 2 })).toEqual([]);
    expect(answerProblems(schema, { decision: "approve", amount: 0 })).toEqual([{ path: "$.amount", message: "must be more than 0" }]);
  });
});
